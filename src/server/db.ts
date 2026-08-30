import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import { redactValue } from "../shared/redaction.js";

export const COMPANY_ID = "00000000-0000-4000-8000-000000000001";

export type DatabaseContextSource = "api" | "worker";

export interface DatabaseContext {
  companyId: string;
  principalId?: string;
  source: DatabaseContextSource;
}

export interface DatabaseQueryable {
  query<Row extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: readonly unknown[]): Promise<pg.QueryResult<Row>>;
}

export interface DatabasePool extends DatabaseQueryable {
  connect(): Promise<pg.PoolClient>;
  end(): Promise<void>;
}

export type RuntimeDatabaseRole = "r2studio_api" | "r2studio_worker" | "r2studio_bootstrap";

interface RuntimeRoleRow extends pg.QueryResultRow {
  currentUser: string;
  hasAuthTablePrivilege: boolean;
  hasDangerousAttribute: boolean;
  hasRoleMembership: boolean;
  hasUnsafeDatabaseOrSchemaPrivilege: boolean;
  ownsRuntimeObject: boolean;
  sessionUser: string;
}

interface SecurityDefinerGuardRow extends pg.QueryResultRow {
  detail: string;
  kind: string;
}

interface DefaultPrivilegeGuardRow extends pg.QueryResultRow {
  detail: string;
}

interface DefaultPrivilegeGuardOptions {
  /**
   * 신규 owner role은 global pg_default_acl 행이 없을 때 PostgreSQL의 암묵적 PUBLIC
   * function privilege를 가진다. bootstrap의 hardening 전 검사만 이를 허용하고,
   * 명시적으로 저장된 default ACL은 여전히 전부 검사한다.
   */
  allowImplicitPublicDefaults?: boolean;
}

interface SecurityDefinerGuardOptions {
  requireExpectedFunctions?: boolean;
}

interface IntendedSecurityDefinerFunction {
  allowedExecuteRoles: readonly string[];
  identity: string;
  ownerRole: "r2studio_auth_owner" | "r2studio_schema_owner";
  /**
   * 021 이전 데이터베이스는 내부 helper를 아직 갖지 않는다. table 존재 여부를
   * migration 완료 신호로 사용해 과거 volume 검증을 약화하지 않고 계약을 확장한다.
   */
  requiresBootstrapAccessBinding?: boolean;
}

const intendedSecurityDefinerFunctions: readonly IntendedSecurityDefinerFunction[] = [
  {
    identity: "public.r2studio_tenant_access_allowed(uuid)",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: ["r2studio_api", "r2studio_worker"]
  },
  {
    identity: "public.r2studio_agent_access_allowed(uuid)",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: ["r2studio_api", "r2studio_worker"]
  },
  {
    identity: "public.r2studio_task_access_allowed(uuid)",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: ["r2studio_api", "r2studio_worker"]
  },
  {
    identity: "public.r2studio_issue_access_allowed(uuid)",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: ["r2studio_api", "r2studio_worker"]
  },
  {
    identity: "public.r2studio_skill_access_allowed(uuid)",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: ["r2studio_api", "r2studio_worker"]
  },
  {
    identity: "public.r2studio_heartbeat_run_access_allowed(uuid)",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: ["r2studio_api", "r2studio_worker"]
  },
  {
    identity: "public.r2studio_verification_run_access_allowed(uuid)",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: ["r2studio_api", "r2studio_worker"]
  },
  {
    identity: "public.r2studio_authenticate_access_token(text)",
    ownerRole: "r2studio_auth_owner",
    allowedExecuteRoles: ["r2studio_api"]
  },
  {
    identity: "public.r2studio_authentication_ready(text)",
    ownerRole: "r2studio_auth_owner",
    allowedExecuteRoles: ["r2studio_api"]
  },
  {
    identity: "public.r2studio_ensure_bootstrap_access_token(text,uuid,text,text,text,text,text)",
    ownerRole: "r2studio_auth_owner",
    allowedExecuteRoles: ["r2studio_bootstrap"]
  },
  {
    identity: "public.r2studio_ensure_bootstrap_access_token_unbound(text,uuid,text,text,text,text,text)",
    ownerRole: "r2studio_auth_owner",
    allowedExecuteRoles: [],
    requiresBootstrapAccessBinding: true
  },
  {
    identity: "public.r2studio_enforce_tenant_reference()",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: []
  },
  {
    identity: "public.r2studio_reject_company_reassignment()",
    ownerRole: "r2studio_schema_owner",
    allowedExecuteRoles: []
  }
];

const applicationDefaultPrivilegeOwnerRoles = ["r2studio_schema_owner", "r2studio_auth_owner"] as const;

const databaseContextStorage = new AsyncLocalStorage<DatabaseContext>();

/**
 * HTTP request와 Worker tick의 tenant 경계를 connection pool보다 상위에서 보관한다.
 * query마다 새 transaction에만 이 값을 전달하므로, 반환된 pool connection이 다음 요청의
 * company GUC를 보존하는 일이 없다.
 */
export function runWithDatabaseContext<T>(context: DatabaseContext, action: () => T): T {
  return databaseContextStorage.run(Object.freeze({ ...context }), action);
}

export function createPool(): DatabasePool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL이 필요합니다.");
  const rawPool = new pg.Pool({ connectionString, max: 10, idleTimeoutMillis: 30_000 });
  attachDatabasePoolErrorHandler(rawPool);
  return contextualDatabasePool(rawPool);
}

/**
 * 실제 pg.Pool과 test double 모두 같은 tenant-context 규약을 따르게 한다. 이미 감싼
 * pool은 그대로 돌려 이중 transaction wrapper를 만들지 않는다.
 */
export function contextualDatabasePool(pool: DatabasePool): DatabasePool {
  return pool instanceof ContextualDatabasePool ? pool : new ContextualDatabasePool(pool);
}

/**
 * pg는 유휴 연결의 오류를 EventEmitter `error`로 전달한다. listener가 없으면
 * DB 재시작 같은 일시 장애가 Node 프로세스 종료로 승격되므로, 다음 tick/retry가
 * 새 연결을 만들 수 있도록 프로세스 경계에서만 기록한다.
 */
export function attachDatabasePoolErrorHandler(pool: pg.Pool): void {
  pool.on("error", (error: Error) => {
    const code = typeof (error as NodeJS.ErrnoException).code === "string"
      ? (error as NodeJS.ErrnoException).code
      : undefined;
    console.error("database pool idle client error", redactValue({ code, message: error.message }));
  });
}

export async function withTransaction<T>(pool: Pick<DatabasePool, "connect">, action: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let begun = false;
  try {
    await client.query("BEGIN");
    begun = true;
    await applyDatabaseContext(client);
    const result = await action(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    if (begun) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError: unknown) {
        // 최초 DB 오류가 복구 오류에 가려지면 scheduler의 transient 판단과 incident 분석이 왜곡된다.
        console.error("database transaction rollback failed", redactValue(rollbackError));
      }
    }
    throw error;
  } finally { client.release(); }
}

/**
 * Runtime DSN이 schema owner나 BYPASSRLS role로 잘못 배포되면 RLS를 켜도 경계가
 * 사라진다. 서비스 process는 시작 전에 role 이름, attribute, membership, ownership,
 * auth table ACL을 함께 확인해 drift된 service account를 fail-closed 한다.
 */
export async function assertRuntimeDatabaseRole(pool: DatabaseQueryable, expectedRole: RuntimeDatabaseRole): Promise<void> {
  const result = await pool.query<RuntimeRoleRow>(
    `SELECT current_user AS "currentUser",
            session_user AS "sessionUser",
            COALESCE((
              SELECT role.rolsuper
                  OR role.rolbypassrls
                  OR role.rolcreaterole
                  OR role.rolcreatedb
                  OR role.rolreplication
                  OR role.rolinherit
              FROM pg_roles role
              WHERE role.rolname = current_user
            ), true) AS "hasDangerousAttribute",
            EXISTS (
              SELECT 1
              FROM pg_class relation
              JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
              WHERE namespace.nspname = 'public'
                AND relation.relkind IN ('r', 'p', 'S')
                AND relation.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
            )
            OR EXISTS (
              SELECT 1
              FROM pg_proc routine
              JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
              WHERE namespace.nspname = 'public'
                AND routine.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
            )
            OR EXISTS (
              SELECT 1
              FROM pg_type type
              JOIN pg_namespace namespace ON namespace.oid = type.typnamespace
              WHERE namespace.nspname = 'public'
                AND type.typowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
            ) AS "ownsRuntimeObject",
            EXISTS (
              SELECT 1
              FROM pg_auth_members membership
              WHERE membership.member = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                 OR membership.roleid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
            ) AS "hasRoleMembership",
            EXISTS (
              SELECT 1
              FROM pg_namespace namespace
              WHERE namespace.nspname = 'public'
                AND (
                  namespace.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                  OR has_schema_privilege(current_user, namespace.oid, 'CREATE')
                )
            )
            OR EXISTS (
              SELECT 1
              FROM pg_database database
              WHERE database.datname = current_database()
                AND (
                  database.datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                  OR has_database_privilege(current_user, database.oid, 'CREATE')
                  OR has_database_privilege(current_user, database.oid, 'TEMPORARY')
                )
            ) AS "hasUnsafeDatabaseOrSchemaPrivilege",
            EXISTS (
              SELECT 1
              FROM pg_class relation
              JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
              WHERE namespace.nspname = 'public'
                AND relation.relname IN ('auth_principals', 'company_memberships', 'api_access_tokens')
                AND (
                  has_table_privilege(current_user, relation.oid, 'SELECT')
                  OR has_table_privilege(current_user, relation.oid, 'INSERT')
                  OR has_table_privilege(current_user, relation.oid, 'UPDATE')
                  OR has_table_privilege(current_user, relation.oid, 'DELETE')
                  OR has_table_privilege(current_user, relation.oid, 'TRUNCATE')
                  OR has_table_privilege(current_user, relation.oid, 'REFERENCES')
                  OR has_table_privilege(current_user, relation.oid, 'TRIGGER')
                  OR has_any_column_privilege(current_user, relation.oid, 'SELECT')
                  OR has_any_column_privilege(current_user, relation.oid, 'INSERT')
                  OR has_any_column_privilege(current_user, relation.oid, 'UPDATE')
                  OR has_any_column_privilege(current_user, relation.oid, 'REFERENCES')
                )
            ) AS "hasAuthTablePrivilege"`
  );
  const role = result.rows[0];
  if (!role
    || role.currentUser !== expectedRole
    || role.sessionUser !== expectedRole
    || role.hasDangerousAttribute
    || role.ownsRuntimeObject
    || role.hasRoleMembership
    || role.hasUnsafeDatabaseOrSchemaPrivilege
    || role.hasAuthTablePrivilege) {
    throw new Error(`안전하지 않은 runtime DB role입니다. expected=${expectedRole}, current=${role?.currentUser ?? "unknown"}, session=${role?.sessionUser ?? "unknown"}, dangerous=${String(role?.hasDangerousAttribute ?? true)}, ownsRuntimeObject=${String(role?.ownsRuntimeObject ?? true)}, membership=${String(role?.hasRoleMembership ?? true)}, databaseOrSchemaPrivilege=${String(role?.hasUnsafeDatabaseOrSchemaPrivilege ?? true)}, authTablePrivilege=${String(role?.hasAuthTablePrivilege ?? true)}`);
  }
  await assertNoUnexpectedApplicationDefaultPrivileges(pool);
  await assertNoUnexpectedSecurityDefinerFunctions(pool);
}

/**
 * schema/auth owner의 global 또는 public default ACL은 이후 migration이 만드는 object에
 * runtime 권한을 자동 상속시킨다. 이미 존재하는 object ACL과 달리 startup 시점에는
 * 보이지 않을 수 있으므로, owner 자신 외 grant 및 grant option을 모두 fail-closed 한다.
 */
export async function assertNoUnexpectedApplicationDefaultPrivileges(
  pool: DatabaseQueryable,
  options: DefaultPrivilegeGuardOptions = {}
): Promise<void> {
  const allowImplicitPublicDefaults = options.allowImplicitPublicDefaults ?? false;
  const result = await pool.query<DefaultPrivilegeGuardRow>(
    `WITH protected_owners AS (
       SELECT role.oid AS owner_oid, role.rolname AS owner_role
       FROM pg_roles role
       WHERE role.rolname = ANY($1::name[])
     ),
     object_types(object_type, object_type_name) AS (
       VALUES
         ('r'::"char", 'relations'::TEXT),
         ('S'::"char", 'sequences'::TEXT),
         ('f'::"char", 'functions'::TEXT),
         ('T'::"char", 'types'::TEXT),
         ('n'::"char", 'schemas'::TEXT)
     ),
     global_defaults AS (
       SELECT owner.owner_oid,
              owner.owner_role,
              object_type.object_type_name,
              default_acl.oid IS NULL AS is_implicit,
              COALESCE(default_acl.defaclacl, acldefault(object_type.object_type, owner.owner_oid)) AS acl
       FROM protected_owners owner
       CROSS JOIN object_types object_type
       LEFT JOIN pg_default_acl default_acl
         ON default_acl.defaclrole = owner.owner_oid
        AND default_acl.defaclnamespace = 0::oid
        AND default_acl.defaclobjtype = object_type.object_type
     ),
     public_defaults AS (
       SELECT owner.owner_oid,
              owner.owner_role,
              object_type.object_type_name,
              -- NULL ACL은 scoped additive default가 없다는 뜻이다. PostgreSQL은
              -- empty aclitem array literal을 유효한 ACL array로 취급하지 않으므로 그대로 전달한다.
              default_acl.defaclacl AS acl
       FROM protected_owners owner
       CROSS JOIN object_types object_type
       CROSS JOIN (SELECT oid FROM pg_namespace WHERE nspname = 'public') public_namespace
       LEFT JOIN pg_default_acl default_acl
         ON default_acl.defaclrole = owner.owner_oid
        AND default_acl.defaclnamespace = public_namespace.oid
        AND default_acl.defaclobjtype = object_type.object_type
     ),
     violations AS (
       SELECT format(
                'owner=%s, scope=<global>, objectType=%s, grantee=%s, privilege=%s, grantable=%s',
                defaults.owner_role,
                defaults.object_type_name,
                CASE
                  WHEN privilege.grantee = 0 THEN 'PUBLIC'
                  ELSE COALESCE(grantee_role.rolname, privilege.grantee::TEXT)
                END,
                privilege.privilege_type,
                privilege.is_grantable
              ) AS detail
       FROM global_defaults defaults
       JOIN LATERAL aclexplode(defaults.acl) privilege ON true
       LEFT JOIN pg_roles grantee_role ON grantee_role.oid = privilege.grantee
       WHERE (NOT $2::boolean OR NOT defaults.is_implicit)
         AND (privilege.grantee <> defaults.owner_oid OR privilege.is_grantable)
       UNION ALL
       SELECT format(
                'owner=%s, scope=public, objectType=%s, grantee=%s, privilege=%s, grantable=%s',
                defaults.owner_role,
                defaults.object_type_name,
                CASE
                  WHEN privilege.grantee = 0 THEN 'PUBLIC'
                  ELSE COALESCE(grantee_role.rolname, privilege.grantee::TEXT)
                END,
                privilege.privilege_type,
                privilege.is_grantable
              ) AS detail
       FROM public_defaults defaults
       JOIN LATERAL aclexplode(defaults.acl) privilege ON true
       LEFT JOIN pg_roles grantee_role ON grantee_role.oid = privilege.grantee
       WHERE privilege.grantee <> defaults.owner_oid
          OR privilege.is_grantable
     )
     SELECT detail
     FROM violations
     ORDER BY detail`,
    [applicationDefaultPrivilegeOwnerRoles, allowImplicitPublicDefaults]
  );
  if (result.rows.length > 0) {
    const details = result.rows.map((row) => row.detail).join(", ");
    throw new Error(`public/global application default ACL에 허용되지 않은 grant가 있습니다: ${details}. 기존 volume의 default privilege는 자동 revoke하지 않으므로 운영자가 명시적으로 회수한 뒤 재시도하십시오.`);
  }
}

/**
 * RLS table owner가 된 legacy function은 SECURITY DEFINER와 PUBLIC EXECUTE 조합만으로
 * runtime role의 row policy를 우회할 수 있다. extension member를 포함한 allowlist 밖 routine은
 * migration 전환과 service startup 모두에서 중단시켜 catalog drift를 실행 경로로
 * 가져가지 않는다.
 */
export async function assertNoUnexpectedSecurityDefinerFunctions(
  pool: DatabaseQueryable,
  options: SecurityDefinerGuardOptions = {}
): Promise<void> {
  const requireExpectedFunctions = options.requireExpectedFunctions ?? true;
  const bootstrapBindingResult = await pool.query<{ exists: boolean }>(
    "SELECT to_regclass('public.bootstrap_access_binding') IS NOT NULL AS exists"
  );
  const bootstrapBindingExists = bootstrapBindingResult.rows[0]?.exists === true;
  const expectedFunctions = intendedSecurityDefinerFunctions.filter((routine) => (
    !routine.requiresBootstrapAccessBinding || bootstrapBindingExists
  ));
  const result = await pool.query<SecurityDefinerGuardRow>(
    `WITH expected AS (
       SELECT item.identity,
              item.owner_role,
              item.allowed_execute_roles
       FROM jsonb_to_recordset($1::jsonb) AS item(
         identity TEXT,
         owner_role NAME,
         allowed_execute_roles NAME[]
       )
     ),
     resolved AS (
       SELECT expected.identity,
              expected.owner_role,
              expected.allowed_execute_roles,
              to_regprocedure(expected.identity) AS routine_oid
       FROM expected
     )
     SELECT 'missing' AS kind,
            resolved.identity || '(missing)' AS detail
     FROM resolved
     WHERE $2::boolean
       AND resolved.routine_oid IS NULL
     UNION ALL
     SELECT 'contract' AS kind,
            format('%s(prosecdef=%s, owner=%s, expected_owner=%s)', resolved.identity, routine.prosecdef, owner_role.rolname, resolved.owner_role) AS detail
     FROM resolved
     JOIN pg_proc routine ON routine.oid = resolved.routine_oid
     JOIN pg_roles owner_role ON owner_role.oid = routine.proowner
     WHERE NOT routine.prosecdef
        OR owner_role.rolname <> resolved.owner_role
     UNION ALL
     SELECT 'acl' AS kind,
            format(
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
     SELECT 'acl' AS kind,
            format('%s(grantee=%s, privilege=EXECUTE, missing=true)', resolved.identity, allowed.role_name) AS detail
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
     UNION ALL
     SELECT 'unexpected' AS kind,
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
            ) AS detail
     FROM pg_proc routine
     JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
     JOIN pg_roles owner_role ON owner_role.oid = routine.proowner
     WHERE namespace.nspname = 'public'
       AND routine.prosecdef
       AND NOT EXISTS (
         SELECT 1
         FROM resolved
         WHERE resolved.routine_oid = routine.oid
       )
     ORDER BY kind, detail`,
    [JSON.stringify(expectedFunctions), requireExpectedFunctions]
  );
  if (result.rows.length > 0) {
    const details = result.rows.map((row) => `${row.kind}:${row.detail}`).join(', ');
    throw new Error(`안전하지 않은 public SECURITY DEFINER 함수 계약이 있습니다: ${details}. legacy/custom 함수는 SECURITY INVOKER 전환 또는 제거하고, 의도된 함수의 owner·EXECUTE ACL만 allowlist와 일치시킨 뒤 재시도하십시오.`);
  }
}

class ContextualDatabasePool implements DatabasePool {
  public constructor(private readonly pool: DatabasePool) {}

  public async query<Row extends pg.QueryResultRow = pg.QueryResultRow>(text: string, values?: readonly unknown[]): Promise<pg.QueryResult<Row>> {
    const context = databaseContextStorage.getStore();
    if (!context) return this.pool.query<Row>(text, values);

    const client = await this.pool.connect();
    let begun = false;
    try {
      await client.query("BEGIN");
      begun = true;
      await applyDatabaseContext(client, context);
      const result = await client.query<Row>(text, values as unknown[] | undefined);
      await client.query("COMMIT");
      return result;
    } catch (error: unknown) {
      if (begun) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError: unknown) {
          console.error("database contextual query rollback failed", redactValue(rollbackError));
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  public connect(): Promise<pg.PoolClient> {
    return this.pool.connect();
  }

  public end(): Promise<void> {
    return this.pool.end();
  }
}

async function applyDatabaseContext(client: pg.PoolClient, explicitContext?: DatabaseContext): Promise<void> {
  const context = explicitContext ?? databaseContextStorage.getStore();
  if (!context) return;
  await client.query(
    `SELECT set_config('r2studio.company_id', $1, true),
            set_config('r2studio.principal_id', $2, true),
            set_config('r2studio.context_source', $3, true)`,
    [context.companyId, context.principalId ?? "", context.source]
  );
}
