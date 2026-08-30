ALTER TABLE heartbeat_runs
  ADD COLUMN IF NOT EXISTS error_class TEXT,
  ADD COLUMN IF NOT EXISTS error_fingerprint TEXT;

ALTER TABLE task_checkpoints
  ADD COLUMN IF NOT EXISTS error_class TEXT,
  ADD COLUMN IF NOT EXISTS error_fingerprint TEXT;

ALTER TABLE issue_checkpoints
  ADD COLUMN IF NOT EXISTS error_class TEXT,
  ADD COLUMN IF NOT EXISTS error_fingerprint TEXT;

ALTER TABLE heartbeat_runs
  DROP CONSTRAINT IF EXISTS heartbeat_runs_error_metadata_presence_check,
  ADD CONSTRAINT heartbeat_runs_error_metadata_presence_check CHECK (
    (error_class IS NULL) = (error_fingerprint IS NULL)
  ),
  DROP CONSTRAINT IF EXISTS heartbeat_runs_error_class_format_check,
  ADD CONSTRAINT heartbeat_runs_error_class_format_check CHECK (
    error_class IS NULL OR error_class ~ '^[a-z][a-z0-9_]{2,62}$'
  ),
  DROP CONSTRAINT IF EXISTS heartbeat_runs_error_fingerprint_format_check,
  ADD CONSTRAINT heartbeat_runs_error_fingerprint_format_check CHECK (
    error_fingerprint IS NULL OR error_fingerprint ~ '^[0-9a-f]{64}$'
  );

ALTER TABLE task_checkpoints
  DROP CONSTRAINT IF EXISTS task_checkpoints_error_metadata_presence_check,
  ADD CONSTRAINT task_checkpoints_error_metadata_presence_check CHECK (
    (error_class IS NULL) = (error_fingerprint IS NULL)
  ),
  DROP CONSTRAINT IF EXISTS task_checkpoints_error_class_format_check,
  ADD CONSTRAINT task_checkpoints_error_class_format_check CHECK (
    error_class IS NULL OR error_class ~ '^[a-z][a-z0-9_]{2,62}$'
  ),
  DROP CONSTRAINT IF EXISTS task_checkpoints_error_fingerprint_format_check,
  ADD CONSTRAINT task_checkpoints_error_fingerprint_format_check CHECK (
    error_fingerprint IS NULL OR error_fingerprint ~ '^[0-9a-f]{64}$'
  );

ALTER TABLE issue_checkpoints
  DROP CONSTRAINT IF EXISTS issue_checkpoints_error_metadata_presence_check,
  ADD CONSTRAINT issue_checkpoints_error_metadata_presence_check CHECK (
    (error_class IS NULL) = (error_fingerprint IS NULL)
  ),
  DROP CONSTRAINT IF EXISTS issue_checkpoints_error_class_format_check,
  ADD CONSTRAINT issue_checkpoints_error_class_format_check CHECK (
    error_class IS NULL OR error_class ~ '^[a-z][a-z0-9_]{2,62}$'
  ),
  DROP CONSTRAINT IF EXISTS issue_checkpoints_error_fingerprint_format_check,
  ADD CONSTRAINT issue_checkpoints_error_fingerprint_format_check CHECK (
    error_fingerprint IS NULL OR error_fingerprint ~ '^[0-9a-f]{64}$'
  );

CREATE INDEX IF NOT EXISTS heartbeat_runs_failure_fingerprint_idx
  ON heartbeat_runs(issue_id, execution_contract_revision, error_fingerprint, started_at DESC)
  WHERE status = 'failed' AND error_fingerprint IS NOT NULL;
