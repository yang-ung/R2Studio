CREATE TABLE agent_prompt_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  agent_id UUID NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'active', 'retired')),
  role_template_name TEXT NOT NULL CHECK (char_length(role_template_name) BETWEEN 2 AND 120),
  role_template_markdown TEXT NOT NULL CHECK (char_length(role_template_markdown) BETWEEN 10 AND 50000),
  agent_overlay_markdown TEXT NOT NULL DEFAULT '' CHECK (char_length(agent_overlay_markdown) <= 50000),
  content_sha256 TEXT NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  approved_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(company_id, agent_id, version),
  UNIQUE(company_id, id)
);

CREATE UNIQUE INDEX agent_prompt_profiles_one_active_idx
  ON agent_prompt_profiles(agent_id)
  WHERE status = 'active';
CREATE INDEX agent_prompt_profiles_agent_idx
  ON agent_prompt_profiles(company_id, agent_id, version DESC);

ALTER TABLE agents ADD COLUMN active_prompt_profile_id UUID;

INSERT INTO agent_prompt_profiles (
  company_id, agent_id, version, status, role_template_name,
  role_template_markdown, agent_overlay_markdown, content_sha256, approved_at, activated_at
)
SELECT
  a.company_id, a.id, 1, 'active', 'legacy-system-prompt',
  a.system_prompt, '',
  encode(digest('v1' || E'\n' || 'legacy-system-prompt' || E'\n' || a.system_prompt || E'\n', 'sha256'), 'hex'),
  now(), now()
FROM agents a
WHERE NOT EXISTS (
  SELECT 1 FROM agent_prompt_profiles profile WHERE profile.agent_id = a.id
);

UPDATE agents a
SET active_prompt_profile_id = profile.id
FROM agent_prompt_profiles profile
WHERE profile.agent_id = a.id
  AND profile.status = 'active'
  AND a.active_prompt_profile_id IS NULL;

ALTER TABLE agents
  ADD CONSTRAINT agents_active_prompt_profile_fk
  FOREIGN KEY (company_id, active_prompt_profile_id)
  REFERENCES agent_prompt_profiles(company_id, id)
  DEFERRABLE INITIALLY IMMEDIATE;

CREATE OR REPLACE FUNCTION r2studio_validate_active_prompt_profile() RETURNS trigger AS $$
BEGIN
  IF NEW.active_prompt_profile_id IS NULL THEN
    RAISE EXCEPTION 'agent_prompt_profile_required';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM agent_prompt_profiles profile
    WHERE profile.id = NEW.active_prompt_profile_id
      AND profile.company_id = NEW.company_id
      AND profile.agent_id = NEW.id
      AND profile.status = 'active'
  ) THEN
    RAISE EXCEPTION 'agent_active_prompt_profile_invalid';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER agents_active_prompt_profile_valid
AFTER INSERT OR UPDATE OF active_prompt_profile_id, company_id ON agents
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION r2studio_validate_active_prompt_profile();

ALTER TABLE heartbeat_runs
  ADD COLUMN prompt_profile_id UUID,
  ADD COLUMN prompt_profile_version INTEGER,
  ADD COLUMN prompt_profile_sha256 TEXT,
  ADD COLUMN effective_prompt_sha256 TEXT;

ALTER TABLE heartbeat_runs
  ADD CONSTRAINT heartbeat_runs_prompt_profile_metadata_check CHECK (
    (prompt_profile_id IS NULL AND prompt_profile_version IS NULL AND prompt_profile_sha256 IS NULL AND effective_prompt_sha256 IS NULL)
    OR (prompt_profile_id IS NOT NULL AND prompt_profile_version IS NOT NULL AND prompt_profile_version >= 1
      AND prompt_profile_sha256 ~ '^[0-9a-f]{64}$'
      AND (effective_prompt_sha256 IS NULL OR effective_prompt_sha256 ~ '^[0-9a-f]{64}$'))
  );

GRANT SELECT, INSERT, UPDATE ON public.agent_prompt_profiles TO r2studio_api;
GRANT SELECT ON public.agent_prompt_profiles TO r2studio_worker;

ALTER TABLE public.agent_prompt_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.agent_prompt_profiles FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_tenant_access_allowed(company_id))
  WITH CHECK (public.r2studio_tenant_access_allowed(company_id));
