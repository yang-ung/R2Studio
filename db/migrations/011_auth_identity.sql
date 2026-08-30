CREATE TABLE auth_principals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (kind IN ('human', 'service')),
  subject TEXT NOT NULL CHECK (char_length(btrim(subject)) BETWEEN 1 AND 255),
  display_name TEXT NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 255),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, subject)
);

CREATE TABLE company_memberships (
  principal_id UUID NOT NULL REFERENCES auth_principals(id) ON DELETE CASCADE,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'operator', 'reviewer', 'approver', 'viewer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, company_id)
);

CREATE INDEX company_memberships_company_principal_idx
  ON company_memberships(company_id, principal_id)
  WHERE status = 'active';

CREATE TABLE api_access_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  principal_id UUID NOT NULL REFERENCES auth_principals(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  label TEXT NOT NULL DEFAULT 'default' CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'active' AND revoked_at IS NULL) OR status = 'revoked')
);

CREATE INDEX api_access_tokens_principal_active_idx
  ON api_access_tokens(principal_id, expires_at)
  WHERE status = 'active';

ALTER TABLE audit_events
  ADD COLUMN IF NOT EXISTS actor_principal_id UUID REFERENCES auth_principals(id) ON DELETE SET NULL;

ALTER TABLE activity_events
  ADD COLUMN IF NOT EXISTS actor_principal_id UUID REFERENCES auth_principals(id) ON DELETE SET NULL;

ALTER TABLE issue_comments
  ADD COLUMN IF NOT EXISTS actor_principal_id UUID REFERENCES auth_principals(id) ON DELETE SET NULL;

CREATE INDEX audit_events_actor_principal_created_idx
  ON audit_events(actor_principal_id, created_at DESC)
  WHERE actor_principal_id IS NOT NULL;

CREATE INDEX activity_events_actor_principal_created_idx
  ON activity_events(actor_principal_id, created_at DESC)
  WHERE actor_principal_id IS NOT NULL;

CREATE INDEX issue_comments_actor_principal_created_idx
  ON issue_comments(actor_principal_id, created_at DESC)
  WHERE actor_principal_id IS NOT NULL;
