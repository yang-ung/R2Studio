ALTER TABLE agents
  ADD COLUMN IF NOT EXISTS workspace_root_key TEXT,
  ADD COLUMN IF NOT EXISTS workspace_relative_path TEXT;

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS workspace_root_key TEXT,
  ADD COLUMN IF NOT EXISTS workspace_relative_path TEXT;

UPDATE agents
SET workspace_root_key = 'agents',
    workspace_relative_path = slug || '/workspace'
WHERE workspace_path IS NULL
  AND workspace_root_key IS NULL
  AND workspace_relative_path IS NULL;

ALTER TABLE agents
  ADD CONSTRAINT agents_workspace_reference_pair_check
  CHECK ((workspace_root_key IS NULL) = (workspace_relative_path IS NULL)) NOT VALID,
  ADD CONSTRAINT agents_workspace_reference_legacy_check
  CHECK (workspace_path IS NULL OR (workspace_root_key IS NULL AND workspace_relative_path IS NULL)) NOT VALID;

ALTER TABLE projects
  ADD CONSTRAINT projects_workspace_reference_pair_check
  CHECK ((workspace_root_key IS NULL) = (workspace_relative_path IS NULL)) NOT VALID,
  ADD CONSTRAINT projects_workspace_reference_legacy_check
  CHECK (workspace_path IS NULL OR (workspace_root_key IS NULL AND workspace_relative_path IS NULL)) NOT VALID;

ALTER TABLE agents VALIDATE CONSTRAINT agents_workspace_reference_pair_check;
ALTER TABLE agents VALIDATE CONSTRAINT agents_workspace_reference_legacy_check;
ALTER TABLE projects VALIDATE CONSTRAINT projects_workspace_reference_pair_check;
ALTER TABLE projects VALIDATE CONSTRAINT projects_workspace_reference_legacy_check;
