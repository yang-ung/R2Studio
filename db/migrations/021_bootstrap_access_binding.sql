-- bootstrap LOGIN은 장기 credential이므로, 호출자가 고를 수 있는 tenant·identity가 아니라
-- 관리자 소유 singleton binding과 정확히 같은 bootstrap request만 허용한다.
RESET ROLE;
SET ROLE r2studio_schema_owner;
-- 016과 같은 owner 전환 규약으로 auth owner에게 이 migration 범위에서만 CREATE를 준다.
GRANT CREATE ON SCHEMA public TO r2studio_auth_owner;
GRANT REFERENCES ON TABLE public.companies TO r2studio_auth_owner;
SET ROLE r2studio_auth_owner;

CREATE TABLE public.bootstrap_access_binding (
  binding_key BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (binding_key),
  company_id UUID NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  principal_subject TEXT NOT NULL CHECK (btrim(principal_subject) <> '' AND length(principal_subject) <= 255),
  display_name TEXT NOT NULL CHECK (btrim(display_name) <> '' AND length(display_name) <= 255),
  principal_kind TEXT NOT NULL CHECK (principal_kind IN ('human', 'service')),
  membership_role TEXT NOT NULL CHECK (membership_role IN ('owner', 'operator', 'reviewer', 'approver', 'viewer')),
  token_label TEXT NOT NULL CHECK (btrim(token_label) <> '' AND length(token_label) <= 120),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- fresh seed의 default tenant만 자동 binding한다. RLS가 활성화된 existing volume에서
-- 존재 여부를 읽어 추정하지 않고 FK 오류만 흡수해 binding 부재 상태를 fail-closed로 남긴다.
DO $$
BEGIN
  INSERT INTO public.bootstrap_access_binding (
    binding_key, company_id, principal_subject, display_name, principal_kind, membership_role, token_label
  )
  VALUES (TRUE, '00000000-0000-4000-8000-000000000001', 'local-owner', 'Local Owner', 'human', 'owner', 'bootstrap')
  ON CONFLICT (binding_key) DO NOTHING;
EXCEPTION WHEN foreign_key_violation THEN
  NULL;
END
$$;

ALTER FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT)
  RENAME TO r2studio_ensure_bootstrap_access_token_unbound;
REVOKE ALL ON FUNCTION public.r2studio_ensure_bootstrap_access_token_unbound(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, r2studio_bootstrap;

CREATE FUNCTION public.r2studio_ensure_bootstrap_access_token(
  p_token_hash TEXT,
  p_company_id UUID,
  p_principal_subject TEXT,
  p_display_name TEXT,
  p_kind TEXT,
  p_membership_role TEXT,
  p_token_label TEXT
)
RETURNS TABLE (
  principal_id UUID,
  company_id UUID,
  membership_role TEXT,
  display_name TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  binding_company_id UUID;
  binding_principal_subject TEXT;
  binding_display_name TEXT;
  binding_principal_kind TEXT;
  binding_membership_role TEXT;
  binding_token_label TEXT;
BEGIN
  SELECT binding.company_id,
         binding.principal_subject,
         binding.display_name,
         binding.principal_kind,
         binding.membership_role,
         binding.token_label
    INTO binding_company_id,
         binding_principal_subject,
         binding_display_name,
         binding_principal_kind,
         binding_membership_role,
         binding_token_label
    FROM public.bootstrap_access_binding AS binding
   WHERE binding.binding_key = TRUE
   FOR KEY SHARE;

  IF binding_company_id IS NULL THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: 관리자 bootstrap binding이 없습니다.';
  END IF;
  IF p_company_id IS DISTINCT FROM binding_company_id
     OR p_principal_subject IS DISTINCT FROM binding_principal_subject
     OR p_display_name IS DISTINCT FROM binding_display_name
     OR p_kind IS DISTINCT FROM binding_principal_kind
     OR p_membership_role IS DISTINCT FROM binding_membership_role
     OR p_token_label IS DISTINCT FROM binding_token_label THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: 요청이 관리자 bootstrap binding과 일치하지 않습니다.';
  END IF;

  RETURN QUERY
  SELECT *
  FROM public.r2studio_ensure_bootstrap_access_token_unbound(
    p_token_hash,
    p_company_id,
    p_principal_subject,
    p_display_name,
    p_kind,
    p_membership_role,
    p_token_label
  );
END;
$$;

REVOKE ALL ON FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO r2studio_bootstrap;
REVOKE CREATE ON SCHEMA public FROM r2studio_auth_owner;
REVOKE REFERENCES ON TABLE public.companies FROM r2studio_auth_owner;

RESET ROLE;
SET ROLE r2studio_schema_owner;
