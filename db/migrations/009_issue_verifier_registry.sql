ALTER TABLE issues
  ADD COLUMN IF NOT EXISTS criteria_revision INTEGER NOT NULL DEFAULT 1 CHECK (criteria_revision >= 1);

DO $$
DECLARE
  invalid_issue TEXT;
BEGIN
  SELECT identifier INTO invalid_issue
  FROM issues
  WHERE EXISTS (
    SELECT 1
    FROM jsonb_array_elements(acceptance_criteria) AS element(value)
    WHERE jsonb_typeof(element.value) <> 'string'
  )
  LIMIT 1;
  IF invalid_issue IS NOT NULL THEN
    RAISE EXCEPTION 'Issue % has non-string acceptance_criteria; migrate it explicitly before 009_issue_verifier_registry.sql', invalid_issue;
  END IF;
END $$;

CREATE TABLE issue_acceptance_criteria (
  issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  criteria_revision INTEGER NOT NULL CHECK (criteria_revision >= 1),
  criterion_id TEXT NOT NULL CHECK (criterion_id ~ '^[a-z][a-z0-9_-]{0,63}$'),
  position SMALLINT NOT NULL CHECK (position >= 1),
  description TEXT NOT NULL CHECK (char_length(btrim(description)) BETWEEN 3 AND 1000),
  verifier_key TEXT,
  verifier_config JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(verifier_config) = 'object'),
  is_legacy BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (issue_id, criteria_revision, criterion_id),
  UNIQUE (issue_id, criteria_revision, position),
  CHECK ((is_legacy AND verifier_key IS NULL) OR (NOT is_legacy AND verifier_key IS NOT NULL))
);

INSERT INTO issue_acceptance_criteria (issue_id, criteria_revision, criterion_id, position, description, verifier_key, verifier_config, is_legacy)
SELECT
  i.id,
  i.criteria_revision,
  'ac-' || lpad(element.ordinality::text, 3, '0'),
  element.ordinality::smallint,
  element.value #>> '{}',
  NULL,
  '{}'::jsonb,
  true
FROM issues i
CROSS JOIN LATERAL jsonb_array_elements(i.acceptance_criteria) WITH ORDINALITY AS element(value, ordinality);

CREATE INDEX issue_acceptance_criteria_current_idx
  ON issue_acceptance_criteria(issue_id, criteria_revision, position);

CREATE TABLE issue_verification_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  criteria_revision INTEGER NOT NULL CHECK (criteria_revision >= 1),
  issue_status_version INTEGER NOT NULL CHECK (issue_status_version >= 1),
  source TEXT NOT NULL CHECK (source IN ('worker', 'reviewer')),
  heartbeat_run_id UUID REFERENCES heartbeat_runs(id) ON DELETE SET NULL,
  actor_agent_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('passed', 'failed', 'timed_out', 'error', 'configuration_error')),
  criteria_fingerprint_sha256 TEXT NOT NULL CHECK (criteria_fingerprint_sha256 ~ '^[0-9a-f]{64}$'),
  registry_fingerprint_sha256 TEXT NOT NULL CHECK (registry_fingerprint_sha256 ~ '^[0-9a-f]{64}$'),
  workspace_fingerprint_sha256 TEXT NOT NULL CHECK (workspace_fingerprint_sha256 ~ '^[0-9a-f]{64}$'),
  environment_fingerprint JSONB NOT NULL CHECK (jsonb_typeof(environment_fingerprint) = 'object'),
  artifact_manifest JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(artifact_manifest) = 'array'),
  artifact_manifest_sha256 TEXT NOT NULL CHECK (artifact_manifest_sha256 ~ '^[0-9a-f]{64}$'),
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, issue_id, criteria_revision)
);

CREATE INDEX issue_verification_runs_issue_source_idx
  ON issue_verification_runs(issue_id, criteria_revision, source, finished_at DESC);

CREATE TABLE issue_verification_results (
  verification_run_id UUID NOT NULL,
  issue_id UUID NOT NULL,
  criteria_revision INTEGER NOT NULL CHECK (criteria_revision >= 1),
  criterion_id TEXT NOT NULL,
  verifier_key TEXT NOT NULL,
  verifier_definition_sha256 TEXT NOT NULL CHECK (verifier_definition_sha256 ~ '^[0-9a-f]{64}$'),
  outcome TEXT NOT NULL CHECK (outcome IN ('pass', 'fail', 'timeout', 'error', 'configuration_error')),
  exit_code INTEGER,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  stdout_sha256 TEXT NOT NULL CHECK (stdout_sha256 ~ '^[0-9a-f]{64}$'),
  stderr_sha256 TEXT NOT NULL CHECK (stderr_sha256 ~ '^[0-9a-f]{64}$'),
  output_excerpt TEXT NOT NULL DEFAULT '',
  artifact_relative_path TEXT,
  artifact_sha256 TEXT CHECK (artifact_sha256 IS NULL OR artifact_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_byte_size BIGINT CHECK (artifact_byte_size IS NULL OR artifact_byte_size >= 0),
  artifact_media_type TEXT,
  artifact_resolved_path_hash TEXT CHECK (artifact_resolved_path_hash IS NULL OR artifact_resolved_path_hash ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (verification_run_id, criterion_id),
  FOREIGN KEY (verification_run_id, issue_id, criteria_revision)
    REFERENCES issue_verification_runs(id, issue_id, criteria_revision)
    ON DELETE CASCADE,
  FOREIGN KEY (issue_id, criteria_revision, criterion_id)
    REFERENCES issue_acceptance_criteria(issue_id, criteria_revision, criterion_id)
    ON DELETE CASCADE,
  CHECK (outcome <> 'pass' OR exit_code = 0)
);

CREATE INDEX issue_verification_results_issue_criterion_idx
  ON issue_verification_results(issue_id, criteria_revision, criterion_id, created_at DESC);
