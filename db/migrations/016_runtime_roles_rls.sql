-- 이 migration은 password나 role을 만들지 않는다. 기존 volume은 break-glass 관리자 DSN으로
-- `npm run db:bootstrap-roles`를 먼저 실행해 ownership과 runtime login을 준비해야 한다.
DO $$
DECLARE
  missing_roles TEXT[];
  unexpected_acl TEXT[];
  unexpected_membership TEXT[];
BEGIN
  SELECT array_agg(expected.role_name ORDER BY expected.role_name)
  INTO missing_roles
  FROM (VALUES
    ('r2studio_schema_owner'::TEXT),
    ('r2studio_auth_owner'::TEXT),
    ('r2studio_migrator'::TEXT),
    ('r2studio_api'::TEXT),
    ('r2studio_worker'::TEXT),
    ('r2studio_bootstrap'::TEXT)
  ) AS expected(role_name)
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles role WHERE role.rolname = expected.role_name);

  IF missing_roles IS NOT NULL THEN
    RAISE EXCEPTION 'P0-3b runtime role bootstrap이 필요합니다. 누락 role: %. 관리자 DSN으로 npm run db:bootstrap-roles를 먼저 실행하십시오.', array_to_string(missing_roles, ', ');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_roles role
    WHERE role.rolname IN ('r2studio_api', 'r2studio_worker', 'r2studio_migrator', 'r2studio_bootstrap')
      AND (NOT role.rolcanlogin OR role.rolinherit OR role.rolsuper OR role.rolbypassrls OR role.rolcreaterole OR role.rolcreatedb OR role.rolreplication)
  ) THEN
    RAISE EXCEPTION 'runtime/migrator/bootstrap role에 LOGIN, NOINHERIT 또는 least-privilege 속성 위반이 있습니다.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_roles role
    WHERE role.rolname IN ('r2studio_schema_owner', 'r2studio_auth_owner')
      AND (role.rolcanlogin OR role.rolinherit OR role.rolsuper OR role.rolbypassrls OR role.rolcreaterole OR role.rolcreatedb OR role.rolreplication)
  ) THEN
    RAISE EXCEPTION 'schema/auth owner role은 NOLOGIN, NOINHERIT non-superuser여야 합니다.';
  END IF;

  SELECT array_agg(format('%s<-%s(admin=%s,inherit=%s,set=%s)', member_role.rolname, granted_role.rolname, membership.admin_option, membership.inherit_option, membership.set_option) ORDER BY member_role.rolname, granted_role.rolname)
  INTO unexpected_membership
  FROM pg_auth_members membership
  JOIN pg_roles member_role ON member_role.oid = membership.member
  JOIN pg_roles granted_role ON granted_role.oid = membership.roleid
  WHERE (member_role.rolname IN ('r2studio_schema_owner', 'r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
      OR granted_role.rolname IN ('r2studio_schema_owner', 'r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap'))
    AND NOT (
      (member_role.rolname = 'r2studio_schema_owner' AND granted_role.rolname = 'r2studio_auth_owner'
        AND NOT membership.admin_option AND NOT membership.inherit_option AND membership.set_option)
      OR (member_role.rolname = 'r2studio_migrator' AND granted_role.rolname = 'r2studio_schema_owner'
        AND NOT membership.admin_option AND NOT membership.inherit_option AND membership.set_option)
    );
  IF unexpected_membership IS NOT NULL THEN
    RAISE EXCEPTION 'R2Studio DB role topology에 허용되지 않은 membership 또는 option이 있습니다: %. 자동 revoke하지 않습니다.', array_to_string(unexpected_membership, ', ');
  END IF;
  IF (
    SELECT count(*)
    FROM pg_auth_members membership
    JOIN pg_roles member_role ON member_role.oid = membership.member
    JOIN pg_roles granted_role ON granted_role.oid = membership.roleid
    WHERE (member_role.rolname = 'r2studio_schema_owner' AND granted_role.rolname = 'r2studio_auth_owner'
      AND NOT membership.admin_option AND NOT membership.inherit_option AND membership.set_option)
       OR (member_role.rolname = 'r2studio_migrator' AND granted_role.rolname = 'r2studio_schema_owner'
      AND NOT membership.admin_option AND NOT membership.inherit_option AND membership.set_option)
  ) <> 2 THEN
    RAISE EXCEPTION 'R2Studio DB role topology에 필요한 auth_owner→schema_owner, schema_owner→migrator membership이 누락되었습니다.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_class relation
    JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
    JOIN pg_roles role ON role.oid = relation.relowner
    WHERE namespace.nspname = 'public'
      AND relation.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
      AND role.rolname IN ('r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
  ) THEN
    RAISE EXCEPTION 'runtime/auth role이 public application relation을 소유합니다. schema owner 전환을 먼저 완료하십시오.';
  END IF;

  SELECT array_agg(violation.detail ORDER BY violation.detail)
  INTO unexpected_acl
  FROM (
    SELECT format('relation:%s:%s:%s', relation.relname, role.rolname, privilege.privilege_type) AS detail
    FROM pg_class relation
    JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
    JOIN LATERAL aclexplode(relation.relacl) privilege ON true
    JOIN pg_roles role ON role.oid = privilege.grantee
    WHERE namespace.nspname = 'public'
      AND role.rolname IN ('r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
    UNION ALL
    SELECT format('column:%s.%s:%s:%s', relation.relname, attribute.attname, role.rolname, privilege.privilege_type) AS detail
    FROM pg_attribute attribute
    JOIN pg_class relation ON relation.oid = attribute.attrelid
    JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
    JOIN LATERAL aclexplode(attribute.attacl) privilege ON true
    JOIN pg_roles role ON role.oid = privilege.grantee
    WHERE namespace.nspname = 'public'
      AND attribute.attnum > 0
      AND NOT attribute.attisdropped
      AND role.rolname IN ('r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
    UNION ALL
    SELECT format('routine:%s(%s):%s:%s', routine.proname, pg_get_function_identity_arguments(routine.oid), role.rolname, privilege.privilege_type) AS detail
    FROM pg_proc routine
    JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
    JOIN LATERAL aclexplode(routine.proacl) privilege ON true
    JOIN pg_roles role ON role.oid = privilege.grantee
    WHERE namespace.nspname = 'public'
      AND role.rolname IN ('r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
    UNION ALL
    SELECT format('type:%s:%s:%s', type.typname, role.rolname, privilege.privilege_type) AS detail
    FROM pg_type type
    JOIN pg_namespace namespace ON namespace.oid = type.typnamespace
    JOIN LATERAL aclexplode(type.typacl) privilege ON true
    JOIN pg_roles role ON role.oid = privilege.grantee
    WHERE namespace.nspname = 'public'
      AND role.rolname IN ('r2studio_auth_owner', 'r2studio_migrator', 'r2studio_api', 'r2studio_worker', 'r2studio_bootstrap')
  ) violation;
  IF unexpected_acl IS NOT NULL THEN
    RAISE EXCEPTION '016 migration 이전 public application object direct ACL이 남아 있습니다: %. 운영자가 명시적으로 회수한 뒤 다시 실행하십시오.', array_to_string(unexpected_acl, ', ');
  END IF;
END $$;

CREATE TABLE r2studio_worker_service_identities (
  database_role NAME PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (database_role = 'r2studio_worker')
);

INSERT INTO r2studio_worker_service_identities (database_role, company_id)
VALUES ('r2studio_worker', '00000000-0000-4000-8000-000000000001')
ON CONFLICT (database_role) DO UPDATE SET company_id = EXCLUDED.company_id;

CREATE OR REPLACE FUNCTION public.r2studio_current_company_id()
RETURNS UUID
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog
AS $$
DECLARE
  configured_company_id TEXT;
BEGIN
  configured_company_id := current_setting('r2studio.company_id', true);
  IF configured_company_id IS NULL OR configured_company_id = '' THEN
    RETURN NULL;
  END IF;
  RETURN configured_company_id::UUID;
EXCEPTION
  WHEN invalid_text_representation THEN
    -- malformed GUC가 policy error를 통해 fallback access로 변하지 않게 deny한다.
    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.r2studio_tenant_access_allowed(p_company_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  configured_company_id UUID;
  worker_company_id UUID;
BEGIN
  configured_company_id := public.r2studio_current_company_id();
  IF configured_company_id IS NULL OR p_company_id IS DISTINCT FROM configured_company_id THEN
    RETURN false;
  END IF;

  IF session_user = 'r2studio_api' THEN
    RETURN true;
  END IF;

  IF session_user = 'r2studio_worker' THEN
    SELECT identity.company_id
    INTO worker_company_id
    FROM public.r2studio_worker_service_identities identity
    WHERE identity.database_role = session_user::NAME;
    RETURN worker_company_id IS NOT NULL AND worker_company_id = p_company_id;
  END IF;

  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.r2studio_agent_access_allowed(p_agent_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.agents agent
    WHERE agent.id = p_agent_id
      AND public.r2studio_tenant_access_allowed(agent.company_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.r2studio_task_access_allowed(p_task_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.tasks task
    WHERE task.id = p_task_id
      AND public.r2studio_tenant_access_allowed(task.company_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.r2studio_issue_access_allowed(p_issue_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.issues issue
    WHERE issue.id = p_issue_id
      AND public.r2studio_tenant_access_allowed(issue.company_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.r2studio_skill_access_allowed(p_skill_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.skills skill
    WHERE skill.id = p_skill_id
      AND public.r2studio_tenant_access_allowed(skill.company_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.r2studio_heartbeat_run_access_allowed(p_run_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.heartbeat_runs run
    WHERE run.id = p_run_id
      AND public.r2studio_tenant_access_allowed(run.company_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.r2studio_verification_run_access_allowed(p_verification_run_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.issue_verification_runs run
    WHERE run.id = p_verification_run_id
      AND public.r2studio_tenant_access_allowed(run.company_id)
  );
$$;

CREATE OR REPLACE FUNCTION public.r2studio_authenticate_access_token(p_token_hash TEXT)
RETURNS TABLE (
  principal_id UUID,
  display_name TEXT,
  principal_status TEXT,
  company_id UUID,
  membership_role TEXT,
  membership_status TEXT
)
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT principal.id,
         principal.display_name,
         principal.status,
         membership.company_id,
         membership.role,
         membership.status
  FROM public.api_access_tokens token
  JOIN public.auth_principals principal ON principal.id = token.principal_id
  LEFT JOIN public.company_memberships membership ON membership.principal_id = principal.id
  WHERE token.token_hash = p_token_hash
    AND token.status = 'active'
    AND (token.expires_at IS NULL OR token.expires_at > now())
  ORDER BY membership.company_id NULLS LAST;
$$;

CREATE OR REPLACE FUNCTION public.r2studio_authentication_ready(p_token_hash TEXT)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.api_access_tokens token
    JOIN public.auth_principals principal ON principal.id = token.principal_id
    JOIN public.company_memberships membership ON membership.principal_id = principal.id
    WHERE token.status = 'active'
      AND (token.expires_at IS NULL OR token.expires_at > now())
      AND principal.status = 'active'
      AND membership.status = 'active'
      AND (p_token_hash IS NULL OR token.token_hash = p_token_hash)
  );
$$;

CREATE OR REPLACE FUNCTION public.r2studio_ensure_bootstrap_access_token(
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
  stored_principal_id UUID;
  stored_display_name TEXT;
  stored_principal_status TEXT;
  stored_company_id UUID;
  stored_membership_role TEXT;
  stored_membership_status TEXT;
  stored_token_principal_id UUID;
  stored_token_label TEXT;
  stored_token_status TEXT;
  stored_token_expires_at TIMESTAMPTZ;
BEGIN
  IF p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: bootstrap token hash 형식이 올바르지 않습니다.';
  END IF;
  IF p_kind NOT IN ('human', 'service') OR p_membership_role NOT IN ('owner', 'operator', 'reviewer', 'approver', 'viewer') THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: bootstrap principal 또는 membership role이 올바르지 않습니다.';
  END IF;

  INSERT INTO public.auth_principals (kind, subject, display_name, status)
  VALUES (p_kind, p_principal_subject, p_display_name, 'active')
  ON CONFLICT (kind, subject) DO NOTHING;

  SELECT principal.id, principal.display_name, principal.status
  INTO stored_principal_id, stored_display_name, stored_principal_status
  FROM public.auth_principals principal
  WHERE principal.kind = p_kind
    AND principal.subject = p_principal_subject
  FOR UPDATE;
  IF stored_principal_id IS NULL THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: bootstrap principal을 저장하지 못했습니다.';
  END IF;
  IF stored_principal_status <> 'active' THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: 비활성화된 bootstrap principal은 자동으로 활성화할 수 없습니다.';
  END IF;

  INSERT INTO public.company_memberships (principal_id, company_id, role, status)
  VALUES (stored_principal_id, p_company_id, p_membership_role, 'active')
  -- RETURNS TABLE의 output 변수와 column명을 혼동하지 않도록 PK를 명시한다.
  ON CONFLICT ON CONSTRAINT company_memberships_pkey DO NOTHING;

  SELECT membership.company_id, membership.role, membership.status
  INTO stored_company_id, stored_membership_role, stored_membership_status
  FROM public.company_memberships membership
  WHERE membership.principal_id = stored_principal_id
    AND membership.company_id = p_company_id
  FOR UPDATE;
  IF stored_company_id IS NULL THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: bootstrap membership을 저장하지 못했습니다.';
  END IF;
  IF stored_membership_status <> 'active' THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: 비활성화된 bootstrap membership은 자동으로 활성화할 수 없습니다.';
  END IF;

  SELECT token.principal_id, token.label, token.status, token.expires_at
  INTO stored_token_principal_id, stored_token_label, stored_token_status, stored_token_expires_at
  FROM public.api_access_tokens token
  WHERE token.token_hash = p_token_hash
  FOR UPDATE;

  IF stored_token_principal_id IS NULL THEN
    INSERT INTO public.api_access_tokens AS token (principal_id, token_hash, label, status)
    VALUES (stored_principal_id, p_token_hash, p_token_label, 'active')
    ON CONFLICT (token_hash) DO NOTHING
    RETURNING token.principal_id, token.label, token.status, token.expires_at
    INTO stored_token_principal_id, stored_token_label, stored_token_status, stored_token_expires_at;

    IF stored_token_principal_id IS NULL THEN
      SELECT token.principal_id, token.label, token.status, token.expires_at
      INTO stored_token_principal_id, stored_token_label, stored_token_status, stored_token_expires_at
      FROM public.api_access_tokens token
      WHERE token.token_hash = p_token_hash
      FOR UPDATE;
    END IF;
  END IF;

  IF stored_token_principal_id IS NULL THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: bootstrap token을 저장하지 못했습니다.';
  END IF;
  IF stored_token_principal_id <> stored_principal_id THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: bootstrap token은 다른 principal에 이미 연결되어 있습니다.';
  END IF;
  IF stored_token_label <> p_token_label THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: bootstrap token label이 기존 정책과 다릅니다.';
  END IF;
  IF stored_token_status <> 'active' OR (stored_token_expires_at IS NOT NULL AND stored_token_expires_at <= now()) THEN
    RAISE EXCEPTION 'R2STUDIO_BOOTSTRAP: revoked 또는 만료된 bootstrap token은 자동으로 활성화할 수 없습니다.';
  END IF;

  -- 새 hash가 active임을 확인한 후에만 같은 label의 이전 token을 폐기한다.
  UPDATE public.api_access_tokens token
  SET status = 'revoked',
      revoked_at = COALESCE(token.revoked_at, now()),
      updated_at = now()
  WHERE token.principal_id = stored_principal_id
    AND token.label = p_token_label
    AND token.token_hash <> p_token_hash
    AND token.status = 'active';

  RETURN QUERY
  SELECT stored_principal_id, stored_company_id, stored_membership_role, stored_display_name;
END;
$$;

-- PostgreSQL은 함수의 새 owner가 소유권 이전 순간 schema CREATE 권한을 갖도록 요구한다.
-- auth owner는 완료 후 함수를 추가 생성할 필요가 없으므로 이 권한은 즉시 회수한다.
GRANT CREATE ON SCHEMA public TO r2studio_auth_owner;
ALTER FUNCTION public.r2studio_authenticate_access_token(TEXT) OWNER TO r2studio_auth_owner;
ALTER FUNCTION public.r2studio_authentication_ready(TEXT) OWNER TO r2studio_auth_owner;
ALTER FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) OWNER TO r2studio_auth_owner;
REVOKE CREATE ON SCHEMA public FROM r2studio_auth_owner;

-- 앞의 ALTER OWNER 뒤에는 schema owner가 더 이상 auth helper ACL을 변경할 수 없다.
-- migrator의 session role로 RESET한 뒤 schema owner를 다시 assume해, 이후 DDL도 동일한
-- maintenance owner로 계속 실행한다.
GRANT USAGE ON SCHEMA public TO r2studio_auth_owner;
SET ROLE r2studio_auth_owner;
REVOKE ALL ON FUNCTION public.r2studio_authenticate_access_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_authentication_ready(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.r2studio_authenticate_access_token(TEXT), public.r2studio_authentication_ready(TEXT) TO r2studio_api;
GRANT EXECUTE ON FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO r2studio_bootstrap;
RESET ROLE;
SET ROLE r2studio_schema_owner;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
-- extension member 함수의 owner는 PostgreSQL이 개별 변경을 허용하지 않는다. runtime
-- security function만 명시적으로 PUBLIC에서 제거해 기존 volume의 extension 소유권에
-- 의존하지 않는다.
REVOKE ALL ON FUNCTION public.r2studio_current_company_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_tenant_access_allowed(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_agent_access_allowed(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_task_access_allowed(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_issue_access_allowed(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_skill_access_allowed(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_heartbeat_run_access_allowed(UUID) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_verification_run_access_allowed(UUID) FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO r2studio_api, r2studio_auth_owner, r2studio_bootstrap, r2studio_worker;
GRANT SELECT, INSERT, UPDATE ON public.auth_principals, public.company_memberships, public.api_access_tokens TO r2studio_auth_owner;
GRANT SELECT ON public.schema_migrations TO r2studio_api;
GRANT USAGE ON SEQUENCE public.issue_identifier_sequence TO r2studio_api;
GRANT EXECUTE ON FUNCTION public.r2studio_current_company_id(), public.r2studio_tenant_access_allowed(UUID), public.r2studio_agent_access_allowed(UUID), public.r2studio_task_access_allowed(UUID), public.r2studio_issue_access_allowed(UUID), public.r2studio_skill_access_allowed(UUID), public.r2studio_heartbeat_run_access_allowed(UUID), public.r2studio_verification_run_access_allowed(UUID) TO r2studio_api, r2studio_worker;

-- application query audit 결과의 tenant 또는 tenant-derived relation만 runtime role에 노출한다.
GRANT SELECT ON public.companies, public.agents, public.departments, public.tasks, public.wiki_pages, public.memory_proposals, public.heartbeat_runs, public.audit_events, public.approvals, public.goals, public.projects, public.issues, public.work_products, public.activity_events, public.skills, public.agent_execution_locks, public.agent_skill_assignments, public.task_checkpoints, public.issue_acceptance_criteria, public.issue_checkpoints, public.issue_comments, public.issue_dependencies, public.issue_execution_contracts, public.issue_verification_runs, public.issue_verification_results TO r2studio_api, r2studio_worker;

GRANT INSERT, UPDATE ON public.agents, public.tasks, public.wiki_pages, public.memory_proposals, public.heartbeat_runs, public.audit_events, public.approvals, public.goals, public.projects, public.issues, public.work_products, public.activity_events, public.skills, public.agent_skill_assignments, public.issue_acceptance_criteria, public.issue_comments, public.issue_dependencies, public.issue_execution_contracts TO r2studio_api;
GRANT INSERT, UPDATE ON public.agents, public.tasks, public.memory_proposals, public.heartbeat_runs, public.audit_events, public.approvals, public.issues, public.work_products, public.activity_events, public.agent_execution_locks, public.task_checkpoints, public.issue_checkpoints, public.issue_verification_runs, public.issue_verification_results TO r2studio_worker;
GRANT DELETE ON public.agent_execution_locks, public.heartbeat_runs TO r2studio_worker;

ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC;

ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.companies FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_tenant_access_allowed(id))
  WITH CHECK (public.r2studio_tenant_access_allowed(id));

DO $$
DECLARE
  table_name TEXT;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'agents',
    'approvals',
    'audit_events',
    'departments',
    'goals',
    'heartbeat_runs',
    'issues',
    'memory_proposals',
    'projects',
    'skills',
    'tasks',
    'wiki_pages',
    'work_products',
    'activity_events',
    'issue_verification_runs'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY r2studio_tenant_isolation ON public.%I FOR ALL TO r2studio_api, r2studio_worker USING (public.r2studio_tenant_access_allowed(company_id)) WITH CHECK (public.r2studio_tenant_access_allowed(company_id))',
      table_name
    );
  END LOOP;
END $$;

ALTER TABLE public.agent_execution_locks ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.agent_execution_locks FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_agent_access_allowed(agent_id) AND public.r2studio_heartbeat_run_access_allowed(run_id))
  WITH CHECK (public.r2studio_agent_access_allowed(agent_id) AND public.r2studio_heartbeat_run_access_allowed(run_id));

ALTER TABLE public.agent_skill_assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.agent_skill_assignments FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_agent_access_allowed(agent_id) AND public.r2studio_skill_access_allowed(skill_id))
  WITH CHECK (public.r2studio_agent_access_allowed(agent_id) AND public.r2studio_skill_access_allowed(skill_id));

ALTER TABLE public.task_checkpoints ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.task_checkpoints FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_task_access_allowed(task_id) AND public.r2studio_agent_access_allowed(agent_id) AND (run_id IS NULL OR public.r2studio_heartbeat_run_access_allowed(run_id)))
  WITH CHECK (public.r2studio_task_access_allowed(task_id) AND public.r2studio_agent_access_allowed(agent_id) AND (run_id IS NULL OR public.r2studio_heartbeat_run_access_allowed(run_id)));

ALTER TABLE public.issue_acceptance_criteria ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.issue_acceptance_criteria FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_issue_access_allowed(issue_id))
  WITH CHECK (public.r2studio_issue_access_allowed(issue_id));

ALTER TABLE public.issue_checkpoints ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.issue_checkpoints FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_issue_access_allowed(issue_id) AND public.r2studio_agent_access_allowed(agent_id) AND (run_id IS NULL OR public.r2studio_heartbeat_run_access_allowed(run_id)))
  WITH CHECK (public.r2studio_issue_access_allowed(issue_id) AND public.r2studio_agent_access_allowed(agent_id) AND (run_id IS NULL OR public.r2studio_heartbeat_run_access_allowed(run_id)));

ALTER TABLE public.issue_comments ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.issue_comments FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_issue_access_allowed(issue_id))
  WITH CHECK (public.r2studio_issue_access_allowed(issue_id));

ALTER TABLE public.issue_dependencies ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.issue_dependencies FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_issue_access_allowed(issue_id) AND public.r2studio_issue_access_allowed(blocker_issue_id))
  WITH CHECK (public.r2studio_issue_access_allowed(issue_id) AND public.r2studio_issue_access_allowed(blocker_issue_id));

ALTER TABLE public.issue_execution_contracts ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.issue_execution_contracts FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_issue_access_allowed(issue_id))
  WITH CHECK (public.r2studio_issue_access_allowed(issue_id));

ALTER TABLE public.issue_verification_results ENABLE ROW LEVEL SECURITY;
CREATE POLICY r2studio_tenant_isolation ON public.issue_verification_results FOR ALL TO r2studio_api, r2studio_worker
  USING (public.r2studio_issue_access_allowed(issue_id) AND public.r2studio_verification_run_access_allowed(verification_run_id))
  WITH CHECK (public.r2studio_issue_access_allowed(issue_id) AND public.r2studio_verification_run_access_allowed(verification_run_id));
