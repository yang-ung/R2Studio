ALTER TABLE issue_verification_runs
  ADD COLUMN IF NOT EXISTS workspace_generation_id UUID,
  ADD COLUMN IF NOT EXISTS workspace_generation_content_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS workspace_generation_stage_format_version SMALLINT,
  ADD COLUMN IF NOT EXISTS workspace_generation_root_key TEXT,
  ADD COLUMN IF NOT EXISTS workspace_generation_relative_path TEXT;

ALTER TABLE issue_verification_runs
  DROP CONSTRAINT IF EXISTS issue_verification_runs_generation_presence_check,
  ADD CONSTRAINT issue_verification_runs_generation_presence_check CHECK (
    (workspace_generation_id IS NULL)
    = (workspace_generation_content_sha256 IS NULL)
    AND (workspace_generation_id IS NULL)
    = (workspace_generation_stage_format_version IS NULL)
    AND (workspace_generation_id IS NULL)
    = (workspace_generation_root_key IS NULL)
    AND (workspace_generation_id IS NULL)
    = (workspace_generation_relative_path IS NULL)
  ),
  DROP CONSTRAINT IF EXISTS issue_verification_runs_generation_content_sha256_check,
  ADD CONSTRAINT issue_verification_runs_generation_content_sha256_check CHECK (
    workspace_generation_content_sha256 IS NULL
    OR workspace_generation_content_sha256 ~ '^[0-9a-f]{64}$'
  ),
  DROP CONSTRAINT IF EXISTS issue_verification_runs_generation_stage_format_check,
  ADD CONSTRAINT issue_verification_runs_generation_stage_format_check CHECK (
    workspace_generation_stage_format_version IS NULL
    OR workspace_generation_stage_format_version = 1
  ),
  DROP CONSTRAINT IF EXISTS issue_verification_runs_generation_workspace_reference_check,
  ADD CONSTRAINT issue_verification_runs_generation_workspace_reference_check CHECK (
    workspace_generation_root_key IS NULL
    OR (
      workspace_generation_root_key ~ '^[a-z][a-z0-9_-]{0,63}$'
      AND char_length(workspace_generation_relative_path) BETWEEN 1 AND 500
      AND position(chr(92) in workspace_generation_relative_path) = 0
      AND workspace_generation_relative_path !~ '(^/|(^|/)[.][.]?(/|$)|//)'
    )
  );

ALTER TABLE issues
  ADD COLUMN IF NOT EXISTS review_source_verification_run_id UUID;

ALTER TABLE issues
  DROP CONSTRAINT IF EXISTS issues_review_source_verification_run_fk,
  ADD CONSTRAINT issues_review_source_verification_run_fk
  FOREIGN KEY (review_source_verification_run_id)
  REFERENCES issue_verification_runs(id)
  ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS issue_verification_runs_generation_idx
  ON issue_verification_runs(issue_id, workspace_generation_id, workspace_generation_root_key, workspace_generation_relative_path, source, finished_at DESC)
  WHERE workspace_generation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS issues_review_source_verification_run_idx
  ON issues(review_source_verification_run_id)
  WHERE review_source_verification_run_id IS NOT NULL;
