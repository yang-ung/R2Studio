-- 016은 RLS policy와 의도된 Security Definer 함수를 설치했다. 그러나 기존 volume의
-- custom routine을 schema owner로 옮기면, PUBLIC EXECUTE인 legacy definer가 owner
-- 권한으로 row policy를 우회할 수 있다. 초기 016은 auth owner로 옮긴 뒤에도 schema
-- owner 상태에서 ACL을 바꾸려 해 세 auth helper의 기본 PUBLIC EXECUTE를 남겼다.
-- 아래의 좁은 repair는 그 알려진 016 결함만 정정하며, 그 외 routine/ACL은 fail-closed다.
GRANT USAGE ON SCHEMA public TO r2studio_auth_owner;
SET ROLE r2studio_auth_owner;
REVOKE ALL ON FUNCTION public.r2studio_authenticate_access_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_authentication_ready(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.r2studio_authenticate_access_token(TEXT), public.r2studio_authentication_ready(TEXT) TO r2studio_api;
GRANT EXECUTE ON FUNCTION public.r2studio_ensure_bootstrap_access_token(TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT) TO r2studio_bootstrap;
RESET ROLE;
SET ROLE r2studio_schema_owner;

DO $$
DECLARE
  acl_violations TEXT[];
  contract_violations TEXT[];
  missing_functions TEXT[];
  unexpected_definers TEXT[];
BEGIN
  WITH expected(identity, owner_role, allowed_execute_roles) AS (
    VALUES
      ('public.r2studio_tenant_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_agent_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_task_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_issue_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_skill_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_heartbeat_run_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_verification_run_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_authenticate_access_token(text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_api']::NAME[]),
      ('public.r2studio_authentication_ready(text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_api']::NAME[]),
      ('public.r2studio_ensure_bootstrap_access_token(text,uuid,text,text,text,text,text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_bootstrap']::NAME[])
  ),
  resolved AS (
    SELECT expected.identity,
           expected.owner_role,
           expected.allowed_execute_roles,
           to_regprocedure(expected.identity) AS routine_oid
    FROM expected
  )
  SELECT array_agg(identity || '(missing)' ORDER BY identity)
  INTO missing_functions
  FROM resolved
  WHERE routine_oid IS NULL;

  IF missing_functions IS NOT NULL THEN
    RAISE EXCEPTION '017 Security Definer allowlist의 함수가 없거나 signature가 다릅니다: %', array_to_string(missing_functions, ', ');
  END IF;

  WITH expected(identity, owner_role, allowed_execute_roles) AS (
    VALUES
      ('public.r2studio_tenant_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_agent_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_task_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_issue_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_skill_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_heartbeat_run_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_verification_run_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_authenticate_access_token(text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_api']::NAME[]),
      ('public.r2studio_authentication_ready(text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_api']::NAME[]),
      ('public.r2studio_ensure_bootstrap_access_token(text,uuid,text,text,text,text,text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_bootstrap']::NAME[])
  ),
  resolved AS (
    SELECT expected.identity,
           expected.owner_role,
           expected.allowed_execute_roles,
           to_regprocedure(expected.identity) AS routine_oid
    FROM expected
  )
  SELECT array_agg(
           format('%s(prosecdef=%s, owner=%s, expected_owner=%s)', resolved.identity, routine.prosecdef, owner_role.rolname, resolved.owner_role)
           ORDER BY resolved.identity
         )
  INTO contract_violations
  FROM resolved
  JOIN pg_proc routine ON routine.oid = resolved.routine_oid
  JOIN pg_roles owner_role ON owner_role.oid = routine.proowner
  WHERE NOT routine.prosecdef
     OR owner_role.rolname <> resolved.owner_role;

  IF contract_violations IS NOT NULL THEN
    RAISE EXCEPTION '017 Security Definer allowlist owner 또는 definer 속성 위반: %', array_to_string(contract_violations, ', ');
  END IF;

  WITH expected(identity, owner_role, allowed_execute_roles) AS (
    VALUES
      ('public.r2studio_tenant_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_agent_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_task_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_issue_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_skill_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_heartbeat_run_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_verification_run_access_allowed(uuid)'::TEXT, 'r2studio_schema_owner'::NAME, ARRAY['r2studio_api', 'r2studio_worker']::NAME[]),
      ('public.r2studio_authenticate_access_token(text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_api']::NAME[]),
      ('public.r2studio_authentication_ready(text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_api']::NAME[]),
      ('public.r2studio_ensure_bootstrap_access_token(text,uuid,text,text,text,text,text)'::TEXT, 'r2studio_auth_owner'::NAME, ARRAY['r2studio_bootstrap']::NAME[])
  ),
  resolved AS (
    SELECT expected.identity,
           expected.owner_role,
           expected.allowed_execute_roles,
           to_regprocedure(expected.identity) AS routine_oid
    FROM expected
  )
  SELECT array_agg(violation.detail ORDER BY violation.detail)
  INTO acl_violations
  FROM (
    SELECT format(
             '%s(grantee=%s, privilege=%s, grantable=%s, acl=%s)',
             resolved.identity,
             CASE
               WHEN privilege.grantee = 0 THEN 'PUBLIC'
               ELSE COALESCE(grantee_role.rolname, privilege.grantee::TEXT)
             END,
             privilege.privilege_type,
             privilege.is_grantable,
             CASE WHEN routine.proacl IS NULL THEN 'NULL(default PUBLIC EXECUTE)' ELSE 'explicit' END
           ) AS detail
    FROM resolved
    JOIN pg_proc routine ON routine.oid = resolved.routine_oid
    JOIN LATERAL aclexplode(COALESCE(routine.proacl, acldefault('f'::"char", routine.proowner))) privilege ON true
    LEFT JOIN pg_roles grantee_role ON grantee_role.oid = privilege.grantee
    WHERE privilege.privilege_type <> 'EXECUTE'
       OR (
         privilege.grantee <> routine.proowner
         AND (
           privilege.grantee = 0
           OR grantee_role.rolname IS NULL
           OR NOT (grantee_role.rolname = ANY(resolved.allowed_execute_roles))
            OR privilege.is_grantable
          )
        )
    UNION ALL
    SELECT format('%s(grantee=%s, privilege=EXECUTE, missing=true)', resolved.identity, allowed.role_name) AS detail
    FROM resolved
    JOIN pg_proc routine ON routine.oid = resolved.routine_oid
    CROSS JOIN LATERAL unnest(resolved.allowed_execute_roles) AS allowed(role_name)
    WHERE NOT EXISTS (
      SELECT 1
      FROM aclexplode(COALESCE(routine.proacl, acldefault('f'::"char", routine.proowner))) privilege
      JOIN pg_roles grantee_role ON grantee_role.oid = privilege.grantee
      WHERE grantee_role.rolname = allowed.role_name
        AND privilege.privilege_type = 'EXECUTE'
        AND NOT privilege.is_grantable
    )
  ) violation;

  IF acl_violations IS NOT NULL THEN
    RAISE EXCEPTION '017 Security Definer allowlist EXECUTE ACL 위반: %', array_to_string(acl_violations, ', ');
  END IF;

  WITH expected(identity) AS (
    VALUES
      ('public.r2studio_tenant_access_allowed(uuid)'::TEXT),
      ('public.r2studio_agent_access_allowed(uuid)'::TEXT),
      ('public.r2studio_task_access_allowed(uuid)'::TEXT),
      ('public.r2studio_issue_access_allowed(uuid)'::TEXT),
      ('public.r2studio_skill_access_allowed(uuid)'::TEXT),
      ('public.r2studio_heartbeat_run_access_allowed(uuid)'::TEXT),
      ('public.r2studio_verification_run_access_allowed(uuid)'::TEXT),
      ('public.r2studio_authenticate_access_token(text)'::TEXT),
      ('public.r2studio_authentication_ready(text)'::TEXT),
      ('public.r2studio_ensure_bootstrap_access_token(text,uuid,text,text,text,text,text)'::TEXT)
  ),
  resolved AS (
    SELECT to_regprocedure(expected.identity) AS routine_oid
    FROM expected
  )
  SELECT array_agg(
           format(
             'public.%I(%s)(owner=%s, acl=%s, public_execute=%s)',
             routine.proname,
             pg_get_function_identity_arguments(routine.oid),
             owner_role.rolname,
             CASE WHEN routine.proacl IS NULL THEN 'NULL(default PUBLIC EXECUTE)' ELSE 'explicit' END,
             EXISTS (
               SELECT 1
               FROM aclexplode(COALESCE(routine.proacl, acldefault('f'::"char", routine.proowner))) privilege
               WHERE privilege.grantee = 0
                 AND privilege.privilege_type = 'EXECUTE'
             )
           )
           ORDER BY routine.proname, routine.oid
         )
  INTO unexpected_definers
  FROM pg_proc routine
  JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
  JOIN pg_roles owner_role ON owner_role.oid = routine.proowner
  WHERE namespace.nspname = 'public'
    AND routine.prosecdef
    AND NOT EXISTS (
      SELECT 1
      FROM resolved
      WHERE resolved.routine_oid = routine.oid
    );

  IF unexpected_definers IS NOT NULL THEN
    RAISE EXCEPTION '017은 allowlist 밖 public SECURITY DEFINER 함수를 허용하지 않습니다: %. extension member를 포함한 함수 제거 또는 SECURITY INVOKER 전환과 PUBLIC/runtime EXECUTE 명시 회수는 운영자 승인 maintenance action으로 수행한 뒤 다시 실행하십시오.', array_to_string(unexpected_definers, ', ');
  END IF;
END $$;
