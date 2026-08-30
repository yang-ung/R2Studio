ALTER TABLE issues
  ADD COLUMN IF NOT EXISTS execution_contract_revision INTEGER
  CHECK (execution_contract_revision IS NULL OR execution_contract_revision >= 1),
  ADD COLUMN IF NOT EXISTS execution_lock_expires_at TIMESTAMPTZ;

CREATE TABLE issue_execution_contracts (
  issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  execution_contract_revision INTEGER NOT NULL CHECK (execution_contract_revision >= 1),
  scope JSONB NOT NULL CHECK (jsonb_typeof(scope) = 'object'),
  allowed_tools JSONB NOT NULL CHECK (
    jsonb_typeof(allowed_tools) = 'array'
    AND allowed_tools <@ '["filesystem", "git", "test", "web"]'::jsonb
  ),
  risk_class TEXT NOT NULL CHECK (risk_class IN ('low', 'medium', 'high')),
  max_iterations SMALLINT NOT NULL CHECK (max_iterations BETWEEN 1 AND 100),
  max_runtime_seconds INTEGER NOT NULL CHECK (max_runtime_seconds BETWEEN 30 AND 7200),
  max_cost_cents INTEGER NOT NULL CHECK (max_cost_cents BETWEEN 0 AND 1000000),
  max_failures SMALLINT NOT NULL CHECK (max_failures BETWEEN 1 AND max_iterations),
  max_external_actions SMALLINT NOT NULL CHECK (max_external_actions BETWEEN 0 AND 100),
  stop_conditions JSONB NOT NULL CHECK (jsonb_typeof(stop_conditions) = 'object'),
  rollback_strategy TEXT NOT NULL CHECK (rollback_strategy IN ('git_revert', 'manual', 'not_applicable')),
  rollback_instructions TEXT NOT NULL CHECK (char_length(btrim(rollback_instructions)) BETWEEN 3 AND 5000),
  escalation_owner TEXT NOT NULL CHECK (char_length(btrim(escalation_owner)) BETWEEN 3 AND 180),
  contract_sha256 TEXT NOT NULL CHECK (contract_sha256 ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (issue_id, execution_contract_revision)
);

CREATE INDEX issue_execution_contracts_current_idx
  ON issue_execution_contracts(issue_id, execution_contract_revision DESC);

ALTER TABLE heartbeat_runs
  ADD COLUMN IF NOT EXISTS execution_contract_revision INTEGER,
  ADD COLUMN IF NOT EXISTS execution_contract_sha256 TEXT;

ALTER TABLE heartbeat_runs
  DROP CONSTRAINT IF EXISTS heartbeat_runs_execution_contract_presence_check,
  ADD CONSTRAINT heartbeat_runs_execution_contract_presence_check CHECK (
    (execution_contract_revision IS NULL) = (execution_contract_sha256 IS NULL)
  ),
  DROP CONSTRAINT IF EXISTS heartbeat_runs_execution_contract_sha256_check,
  ADD CONSTRAINT heartbeat_runs_execution_contract_sha256_check CHECK (
    execution_contract_sha256 IS NULL OR execution_contract_sha256 ~ '^[0-9a-f]{64}$'
  );

ALTER TABLE heartbeat_runs
  DROP CONSTRAINT IF EXISTS heartbeat_runs_status_check,
  ADD CONSTRAINT heartbeat_runs_status_check CHECK (status IN ('started', 'succeeded', 'failed', 'superseded'));

ALTER TABLE issue_verification_runs
  ADD COLUMN IF NOT EXISTS execution_contract_revision INTEGER,
  ADD COLUMN IF NOT EXISTS execution_contract_sha256 TEXT;

ALTER TABLE issue_verification_runs
  DROP CONSTRAINT IF EXISTS issue_verification_runs_execution_contract_presence_check,
  ADD CONSTRAINT issue_verification_runs_execution_contract_presence_check CHECK (
    (execution_contract_revision IS NULL) = (execution_contract_sha256 IS NULL)
  ),
  DROP CONSTRAINT IF EXISTS issue_verification_runs_execution_contract_sha256_check,
  ADD CONSTRAINT issue_verification_runs_execution_contract_sha256_check CHECK (
    execution_contract_sha256 IS NULL OR execution_contract_sha256 ~ '^[0-9a-f]{64}$'
  );

ALTER TABLE heartbeat_runs
  DROP CONSTRAINT IF EXISTS heartbeat_runs_execution_contract_fk,
  ADD CONSTRAINT heartbeat_runs_execution_contract_fk
  FOREIGN KEY (issue_id, execution_contract_revision)
  REFERENCES issue_execution_contracts(issue_id, execution_contract_revision);

ALTER TABLE issue_verification_runs
  DROP CONSTRAINT IF EXISTS issue_verification_runs_execution_contract_fk,
  ADD CONSTRAINT issue_verification_runs_execution_contract_fk
  FOREIGN KEY (issue_id, execution_contract_revision)
  REFERENCES issue_execution_contracts(issue_id, execution_contract_revision);

CREATE INDEX heartbeat_runs_issue_contract_idx
  ON heartbeat_runs(issue_id, execution_contract_revision, started_at DESC)
  WHERE issue_id IS NOT NULL;

CREATE INDEX issue_verification_runs_issue_contract_idx
  ON issue_verification_runs(issue_id, execution_contract_revision, source, finished_at DESC);
