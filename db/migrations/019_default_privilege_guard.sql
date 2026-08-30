-- 016의 `IN SCHEMA public` default privilege REVOKE는 global function default의
-- PUBLIC EXECUTE를 덮지 않는다. 새 object가 runtime role에 자동 노출되는 것을 막되,
-- 기존 volume의 명시적 non-owner default ACL은 추정해 회수하지 않고 fail-closed한다.
DO $$
DECLARE
  unexpected_default_acl TEXT[];
BEGIN
  SELECT array_agg(violation.detail ORDER BY violation.detail)
  INTO unexpected_default_acl
  FROM (
    SELECT format(
             '%s/%s/%s -> %s:%s(grantable=%s)',
             owner_role.rolname,
             COALESCE(namespace.nspname, '<global>'),
             default_acl.defaclobjtype,
             CASE
               WHEN privilege.grantee = 0 THEN 'PUBLIC'
               ELSE COALESCE(grantee_role.rolname, privilege.grantee::TEXT)
             END,
             privilege.privilege_type,
             privilege.is_grantable
           ) AS detail
    FROM pg_default_acl default_acl
    JOIN pg_roles owner_role ON owner_role.oid = default_acl.defaclrole
    LEFT JOIN pg_namespace namespace ON namespace.oid = default_acl.defaclnamespace
    JOIN LATERAL aclexplode(default_acl.defaclacl) privilege ON true
    LEFT JOIN pg_roles grantee_role ON grantee_role.oid = privilege.grantee
    WHERE owner_role.rolname IN ('r2studio_schema_owner', 'r2studio_auth_owner')
      AND (default_acl.defaclnamespace = 0 OR namespace.nspname = 'public')
      AND (privilege.grantee <> owner_role.oid OR privilege.is_grantable)
  ) violation;

  IF unexpected_default_acl IS NOT NULL THEN
    RAISE EXCEPTION '019 default privilege guard가 non-owner 또는 grant-option default ACL을 허용하지 않습니다: %. 운영자가 backup 확인 뒤 해당 default privilege를 명시적으로 회수한 뒤 다시 실행하십시오.', array_to_string(unexpected_default_acl, ', ');
  END IF;
END $$;

-- global default를 먼저 회수해야 public-schema scoped 설정이 기본 PUBLIC privilege를
-- 상쇄하지 못하는 PostgreSQL default ACL 합성 규칙을 우회할 수 있다.
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON TYPES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_schema_owner REVOKE ALL ON SCHEMAS FROM PUBLIC;

SET ROLE r2studio_auth_owner;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON TYPES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE r2studio_auth_owner REVOKE ALL ON SCHEMAS FROM PUBLIC;
RESET ROLE;
SET ROLE r2studio_schema_owner;

DO $$
DECLARE
  effective_default_acl TEXT[];
BEGIN
  WITH owner_role AS (
    SELECT role.oid, role.rolname
    FROM pg_roles role
    WHERE role.rolname IN ('r2studio_schema_owner', 'r2studio_auth_owner')
  ),
  default_kind(kind) AS (
    VALUES ('r'::"char"), ('S'::"char"), ('f'::"char"), ('T'::"char"), ('n'::"char")
  ),
  global_acl AS (
    SELECT owner_role.oid AS owner_oid,
           owner_role.rolname AS owner_name,
           '<global>'::TEXT AS scope_name,
           default_kind.kind,
           privilege.grantee,
           privilege.privilege_type,
           privilege.is_grantable
    FROM owner_role
    CROSS JOIN default_kind
    LEFT JOIN pg_default_acl default_acl
      ON default_acl.defaclrole = owner_role.oid
     AND default_acl.defaclnamespace = 0
     AND default_acl.defaclobjtype = default_kind.kind
    CROSS JOIN LATERAL aclexplode(COALESCE(default_acl.defaclacl, acldefault(default_kind.kind, owner_role.oid))) privilege
  ),
  public_schema_acl AS (
    SELECT owner_role.oid AS owner_oid,
           owner_role.rolname AS owner_name,
           namespace.nspname AS scope_name,
           default_acl.defaclobjtype AS kind,
           privilege.grantee,
           privilege.privilege_type,
           privilege.is_grantable
    FROM pg_default_acl default_acl
    JOIN owner_role ON owner_role.oid = default_acl.defaclrole
    JOIN pg_namespace namespace ON namespace.oid = default_acl.defaclnamespace
    CROSS JOIN LATERAL aclexplode(default_acl.defaclacl) privilege
    WHERE namespace.nspname = 'public'
  ),
  effective_acl AS (
    SELECT * FROM global_acl
    UNION ALL
    SELECT * FROM public_schema_acl
  )
  SELECT array_agg(
           format(
             '%s/%s/%s -> %s:%s(grantable=%s)',
             effective_acl.owner_name,
             effective_acl.scope_name,
             effective_acl.kind,
             CASE
               WHEN effective_acl.grantee = 0 THEN 'PUBLIC'
               ELSE COALESCE(grantee_role.rolname, effective_acl.grantee::TEXT)
             END,
             effective_acl.privilege_type,
             effective_acl.is_grantable
           )
           ORDER BY effective_acl.owner_name, effective_acl.scope_name, effective_acl.kind, effective_acl.privilege_type
         )
  INTO effective_default_acl
  FROM effective_acl
  LEFT JOIN pg_roles grantee_role ON grantee_role.oid = effective_acl.grantee
  WHERE effective_acl.grantee <> effective_acl.owner_oid
     OR effective_acl.is_grantable;

  IF effective_default_acl IS NOT NULL THEN
    RAISE EXCEPTION '019 default privilege hardening 뒤 non-owner default ACL이 남았습니다: %', array_to_string(effective_default_acl, ', ');
  END IF;
END $$;
