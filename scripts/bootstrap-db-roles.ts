import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertNoUnexpectedApplicationDefaultPrivileges, assertNoUnexpectedSecurityDefinerFunctions } from "../src/server/db.js";

export const databaseRoleNames = {
  api: "r2studio_api",
  authOwner: "r2studio_auth_owner",
  bootstrap: "r2studio_bootstrap",
  migrator: "r2studio_migrator",
  schemaOwner: "r2studio_schema_owner",
  worker: "r2studio_worker"
} as const;

interface LoginRoleConfig {
  connectionLimit: number;
  databaseUrl: string;
  name: string;
}

interface RoleCredentials {
  databaseName: string;
  password: string;
  roleName: string;
}

interface ExistingRoleRow extends pg.QueryResultRow {
  canInherit: boolean;
  canLogin: boolean;
  dangerous: boolean;
  roleName: string;
}

interface AdminRoleRow extends pg.QueryResultRow {
  databaseName: string;
  isSuperuser: boolean;
}

interface OwnershipStatementRow extends pg.QueryResultRow {
  statement: string;
}

interface RoleMembershipRow extends pg.QueryResultRow {
  adminOption: boolean;
  grantedRoleName: string;
  inheritOption: boolean;
  memberRoleName: string;
  setOption: boolean;
}

interface DirectPrivilegeRow extends pg.QueryResultRow {
  objectName: string;
  privilegeType: string;
  roleName: string;
}

const topologyRoleNames = Object.values(databaseRoleNames);
const runtimeRoleNames = [databaseRoleNames.api, databaseRoleNames.worker, databaseRoleNames.bootstrap] as const;
const requiredRoleMemberships = [
  { grantedRoleName: databaseRoleNames.authOwner, memberRoleName: databaseRoleNames.schemaOwner },
  { grantedRoleName: databaseRoleNames.schemaOwner, memberRoleName: databaseRoleNames.migrator }
] as const;

/**
 * 기존 volume 전환에는 object owner를 바꾸는 관리자 권한이 필요하다. 이 명령은 runtime
 * DSN을 만들거나 비밀번호를 출력하지 않으며, 입력된 service role이 없을 때만 생성한다.
 */
export async function bootstrapDatabaseRoles(input: {
  adminDatabaseUrl: string;
  apiDatabaseUrl: string;
  bootstrapDatabaseUrl: string;
  migratorDatabaseUrl: string;
  workerDatabaseUrl: string;
}): Promise<void> {
  const loginRoles: LoginRoleConfig[] = [
    { name: databaseRoleNames.migrator, databaseUrl: input.migratorDatabaseUrl, connectionLimit: 2 },
    { name: databaseRoleNames.api, databaseUrl: input.apiDatabaseUrl, connectionLimit: 20 },
    { name: databaseRoleNames.worker, databaseUrl: input.workerDatabaseUrl, connectionLimit: 10 },
    { name: databaseRoleNames.bootstrap, databaseUrl: input.bootstrapDatabaseUrl, connectionLimit: 1 }
  ];
  const credentials = loginRoles.map((role) => ({ ...role, credentials: parseRoleCredentials(role.databaseUrl, role.name) }));
  const adminPool = new pg.Pool({ connectionString: input.adminDatabaseUrl, max: 1 });
  let bootstrapLoginEnabled = true;

  try {
    const admin = await assertPrivilegedAdministrator(adminPool);
    await assertExistingRoleAttributes(adminPool);
    // 기존 role에 알 수 없는 parent/member edge가 있으면 ownership을 바꾸기 전에 멈춘다.
    // 이 명령은 dedicated service role의 권한 관계를 자동으로 추정·회수하지 않는다.
    await assertRoleTopology(adminPool, { allowMissingRequiredEdges: true });
    // legacy SECURITY DEFINER를 schema owner로 옮긴 뒤에는 table owner RLS bypass가
    // runtime role에 노출될 수 있다. 016 전 DB는 의도 함수가 아직 없으므로 missing은
    // 허용하되, 알려지지 않은 definer routine은 ownership 변경 전에 반드시 막는다.
    await assertNoUnexpectedSecurityDefinerFunctions(adminPool, { requireExpectedFunctions: false });
    for (const roleName of [databaseRoleNames.schemaOwner, databaseRoleNames.authOwner]) {
      await ensureNoLoginRole(adminPool, roleName);
    }
    for (const role of credentials) {
      if (role.credentials.databaseName !== admin.databaseName) {
        throw new Error(`${role.name} DSN의 database가 관리자 연결의 database와 다릅니다.`);
      }
      await ensureLoginRole(adminPool, role.name, role.credentials.password, role.connectionLimit, role.name === databaseRoleNames.bootstrap);
    }

    await grantRequiredRoleMemberships(adminPool);
    await assertRoleTopology(adminPool, { allowMissingRequiredEdges: false });
    await assertNoUnexpectedRuntimeAcl(adminPool, admin.databaseName);
    // 신규 owner의 global pg_default_acl 부재는 PostgreSQL 기본 PUBLIC EXECUTE를 뜻한다.
    // 이 명령이 표준 baseline을 먼저 hardening하므로, 여기서는 암묵값만 허용하고 명시 ACL
    // drift는 ownership 전환 전에 중단한다.
    await assertNoUnexpectedApplicationDefaultPrivileges(adminPool, { allowImplicitPublicDefaults: true });
    await hardenApplicationDefaultPrivileges(adminPool);
    await assertNoUnexpectedApplicationDefaultPrivileges(adminPool);

    await adminPool.query(`REVOKE ALL ON DATABASE ${quoteIdentifier(admin.databaseName)} FROM PUBLIC`);
    await adminPool.query(
      `GRANT CONNECT ON DATABASE ${quoteIdentifier(admin.databaseName)} TO ${[
        databaseRoleNames.api,
        databaseRoleNames.bootstrap,
        databaseRoleNames.migrator,
        databaseRoleNames.worker
      ].map(quoteIdentifier).join(", ")}`
    );
    await adminPool.query(`ALTER SCHEMA public OWNER TO ${quoteIdentifier(databaseRoleNames.schemaOwner)}`);
    await transferPublicSchemaObjects(adminPool, databaseRoleNames.schemaOwner);
    await adminPool.query(`ALTER DATABASE ${quoteIdentifier(admin.databaseName)} OWNER TO ${quoteIdentifier(databaseRoleNames.schemaOwner)}`);
    await adminPool.query("REVOKE ALL ON SCHEMA public FROM PUBLIC");
    await adminPool.query(
      `GRANT USAGE ON SCHEMA public TO ${[
        databaseRoleNames.api,
        databaseRoleNames.authOwner,
        databaseRoleNames.bootstrap,
        databaseRoleNames.worker
      ].map(quoteIdentifier).join(", ")}`
    );
    bootstrapLoginEnabled = await isRoleLoginEnabled(adminPool, databaseRoleNames.bootstrap);
  } finally {
    await adminPool.end();
  }

  for (const role of credentials) {
    if (role.name === databaseRoleNames.bootstrap && !bootstrapLoginEnabled) continue;
    await assertServiceConnection(role.databaseUrl, role.name);
  }
}

async function isRoleLoginEnabled(pool: pg.Pool, roleName: string): Promise<boolean> {
  const result = await pool.query<{ canLogin: boolean }>("SELECT rolcanlogin AS \"canLogin\" FROM pg_roles WHERE rolname = $1", [roleName]);
  const canLogin = result.rows[0]?.canLogin;
  if (canLogin === undefined) throw new Error(`${roleName} role을 찾을 수 없습니다.`);
  return canLogin;
}

async function hardenApplicationDefaultPrivileges(pool: pg.Pool): Promise<void> {
  const objectKinds = ["TABLES", "SEQUENCES", "FUNCTIONS", "TYPES", "SCHEMAS"] as const;
  for (const roleName of [databaseRoleNames.schemaOwner, databaseRoleNames.authOwner]) {
    for (const objectKind of objectKinds) {
      // `IN SCHEMA public`만 지정하면 global function PUBLIC EXECUTE를 상쇄하지 못한다.
      // owner가 새 application object를 만들기 전에 global baseline을 고정한다.
      await pool.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdentifier(roleName)} REVOKE ALL ON ${objectKind} FROM PUBLIC`);
    }
  }
}

async function assertPrivilegedAdministrator(pool: pg.Pool): Promise<AdminRoleRow> {
  const result = await pool.query<AdminRoleRow>(
    `SELECT current_database() AS "databaseName",
            COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS "isSuperuser"`
  );
  const admin = result.rows[0];
  if (!admin?.isSuperuser) {
    throw new Error("R2STUDIO_DATABASE_ADMIN_URL은 role 생성·ownership 전환이 가능한 PostgreSQL superuser여야 합니다.");
  }
  return admin;
}

async function ensureNoLoginRole(pool: pg.Pool, roleName: string): Promise<void> {
  const result = await pool.query<ExistingRoleRow>(
    `SELECT rolname AS "roleName",
            rolcanlogin AS "canLogin",
            rolinherit AS "canInherit",
            rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication AS dangerous
     FROM pg_roles
     WHERE rolname = $1`,
    [roleName]
  );
  const existing = result.rows[0];
  if (existing) {
    assertRoleAttributes(existing, false);
    return;
  }
  await pool.query(`CREATE ROLE ${quoteIdentifier(roleName)} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT`);
}

async function ensureLoginRole(pool: pg.Pool, roleName: string, password: string, connectionLimit: number, allowDisabledExistingRole = false): Promise<void> {
  const result = await pool.query<ExistingRoleRow>(
    `SELECT rolname AS "roleName",
            rolcanlogin AS "canLogin",
            rolinherit AS "canInherit",
            rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication AS dangerous
     FROM pg_roles
     WHERE rolname = $1`,
    [roleName]
  );
  const existing = result.rows[0];
  if (existing) {
    assertRoleAttributes(existing, allowDisabledExistingRole ? undefined : true);
    return;
  }
  await pool.query(
    `CREATE ROLE ${quoteIdentifier(roleName)} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT ${connectionLimit} PASSWORD ${quoteLiteral(password)}`
  );
}

async function assertExistingRoleAttributes(pool: pg.Pool): Promise<void> {
  const result = await pool.query<ExistingRoleRow>(
    `SELECT rolname AS "roleName",
            rolcanlogin AS "canLogin",
            rolinherit AS "canInherit",
            rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication AS dangerous
     FROM pg_roles
     WHERE rolname = ANY($1::name[])`,
    [topologyRoleNames]
  );
  for (const role of result.rows) {
    const expectedLogin = role.roleName === databaseRoleNames.bootstrap
      ? undefined
      : role.roleName === databaseRoleNames.migrator
      || role.roleName === databaseRoleNames.api
      || role.roleName === databaseRoleNames.worker;
    assertRoleAttributes(role, expectedLogin);
  }
}

function assertRoleAttributes(role: ExistingRoleRow, expectedLogin: boolean | undefined): void {
  if ((expectedLogin !== undefined && role.canLogin !== expectedLogin) || role.canInherit || role.dangerous) {
    throw new Error(`${role.roleName} role의 LOGIN, NOINHERIT 또는 least-privilege 속성을 자동으로 변경할 수 없습니다.`);
  }
}

async function assertRoleTopology(pool: pg.Pool, options: { allowMissingRequiredEdges: boolean }): Promise<void> {
  const result = await pool.query<RoleMembershipRow>(
    `SELECT member_role.rolname AS "memberRoleName",
            granted_role.rolname AS "grantedRoleName",
            membership.admin_option AS "adminOption",
            membership.inherit_option AS "inheritOption",
            membership.set_option AS "setOption"
     FROM pg_auth_members membership
     JOIN pg_roles member_role ON member_role.oid = membership.member
     JOIN pg_roles granted_role ON granted_role.oid = membership.roleid
     WHERE member_role.rolname = ANY($1::name[])
        OR granted_role.rolname = ANY($1::name[])
     ORDER BY member_role.rolname, granted_role.rolname`,
    [topologyRoleNames]
  );
  const unexpected = result.rows.filter((edge) => !isRequiredRoleMembership(edge));
  if (unexpected.length > 0) {
    throw new Error(`R2Studio DB role topology에 허용되지 않은 membership 또는 option이 있습니다: ${formatRoleMemberships(unexpected)}. 자동 revoke하지 않습니다.`);
  }
  if (!options.allowMissingRequiredEdges && result.rows.length !== requiredRoleMemberships.length) {
    throw new Error("R2Studio DB role topology에 필요한 membership이 누락되었습니다.");
  }
  if (!options.allowMissingRequiredEdges) {
    for (const required of requiredRoleMemberships) {
      if (!result.rows.some((edge) => edge.memberRoleName === required.memberRoleName && edge.grantedRoleName === required.grantedRoleName)) {
        throw new Error("R2Studio DB role topology에 필요한 membership이 누락되었습니다.");
      }
    }
  }
}

function isRequiredRoleMembership(edge: RoleMembershipRow): boolean {
  return requiredRoleMemberships.some((required) => (
    edge.memberRoleName === required.memberRoleName
    && edge.grantedRoleName === required.grantedRoleName
    && !edge.adminOption
    && !edge.inheritOption
    && edge.setOption
  ));
}

function formatRoleMemberships(edges: readonly RoleMembershipRow[]): string {
  return edges.map((edge) => `${edge.memberRoleName}<-${edge.grantedRoleName}(admin=${edge.adminOption},inherit=${edge.inheritOption},set=${edge.setOption})`).join(", ");
}

async function grantRequiredRoleMemberships(pool: pg.Pool): Promise<void> {
  await pool.query(`GRANT ${quoteIdentifier(databaseRoleNames.schemaOwner)} TO ${quoteIdentifier(databaseRoleNames.migrator)} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE`);
  await pool.query(`GRANT ${quoteIdentifier(databaseRoleNames.authOwner)} TO ${quoteIdentifier(databaseRoleNames.schemaOwner)} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE`);
}

async function assertNoUnexpectedRuntimeAcl(pool: pg.Pool, databaseName: string): Promise<void> {
  const result = await pool.query<DirectPrivilegeRow>(
    `WITH runtime_roles AS (
       SELECT oid, rolname
       FROM pg_roles
       WHERE rolname = ANY($1::name[])
     )
     SELECT role.rolname AS "roleName", 'schema:public' AS "objectName", privilege.privilege_type AS "privilegeType"
     FROM pg_namespace namespace
     JOIN LATERAL aclexplode(COALESCE(namespace.nspacl, acldefault('n', namespace.nspowner))) privilege ON true
     JOIN runtime_roles role ON role.oid = privilege.grantee
     WHERE namespace.nspname = 'public'
       AND (privilege.privilege_type <> 'USAGE' OR privilege.is_grantable)
     UNION ALL
     SELECT role.rolname AS "roleName", 'database:' || database.datname AS "objectName", privilege.privilege_type AS "privilegeType"
     FROM pg_database database
     JOIN LATERAL aclexplode(COALESCE(database.datacl, acldefault('d', database.datdba))) privilege ON true
     JOIN runtime_roles role ON role.oid = privilege.grantee
     WHERE database.datname = $2
       AND (privilege.privilege_type IN ('CREATE', 'TEMPORARY') OR privilege.is_grantable)
     UNION ALL
     SELECT role.rolname AS "roleName", 'table:' || relation.relname AS "objectName", privilege.privilege_type AS "privilegeType"
     FROM pg_class relation
     JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
     JOIN LATERAL aclexplode(COALESCE(relation.relacl, acldefault(CASE WHEN relation.relkind = 'S' THEN 'S'::"char" ELSE 'r'::"char" END, relation.relowner))) privilege ON true
     JOIN runtime_roles role ON role.oid = privilege.grantee
     WHERE namespace.nspname = 'public'
       AND relation.relname IN ('auth_principals', 'company_memberships', 'api_access_tokens')
     UNION ALL
     SELECT role.rolname AS "roleName", 'column:' || relation.relname || '.' || attribute.attname AS "objectName", privilege.privilege_type AS "privilegeType"
     FROM pg_attribute attribute
     JOIN pg_class relation ON relation.oid = attribute.attrelid
     JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
     JOIN LATERAL aclexplode(attribute.attacl) privilege ON true
     JOIN runtime_roles role ON role.oid = privilege.grantee
     WHERE namespace.nspname = 'public'
       AND attribute.attnum > 0
       AND NOT attribute.attisdropped
       AND relation.relname IN ('auth_principals', 'company_memberships', 'api_access_tokens')
     UNION ALL
     SELECT role.rolname AS "roleName", 'relation:' || relation.relname AS "objectName", privilege.privilege_type AS "privilegeType"
     FROM pg_class relation
     JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
     JOIN LATERAL aclexplode(COALESCE(relation.relacl, acldefault(CASE WHEN relation.relkind = 'S' THEN 'S'::"char" ELSE 'r'::"char" END, relation.relowner))) privilege ON true
     JOIN runtime_roles role ON role.oid = privilege.grantee
     WHERE namespace.nspname = 'public'
       AND relation.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
       AND privilege.privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')
     ORDER BY "roleName", "objectName", "privilegeType"`,
    [runtimeRoleNames, databaseName]
  );
  if (result.rows.length > 0) {
    const details = result.rows.map((row) => `${row.roleName}:${row.objectName}:${row.privilegeType}`).join(", ");
    throw new Error(`runtime DB role에 허용되지 않은 직접 ACL이 있습니다: ${details}. 자동 revoke하지 않습니다.`);
  }
}

function parseRoleCredentials(databaseUrl: string, expectedRoleName: string): RoleCredentials {
  let value: URL;
  try {
    value = new URL(databaseUrl);
  } catch {
    throw new Error(`${expectedRoleName} DSN 형식이 올바르지 않습니다.`);
  }
  if (value.protocol !== "postgres:" && value.protocol !== "postgresql:") {
    throw new Error(`${expectedRoleName} DSN은 PostgreSQL URL이어야 합니다.`);
  }
  const roleName = decodeURIComponent(value.username);
  const password = decodeURIComponent(value.password);
  const databaseName = decodeURIComponent(value.pathname.replace(/^\//u, ""));
  if (roleName !== expectedRoleName || !password || !databaseName) {
    throw new Error(`${expectedRoleName} DSN은 해당 role 이름, 비어 있지 않은 password, database를 모두 가져야 합니다.`);
  }
  return { databaseName, password, roleName };
}

async function assertServiceConnection(databaseUrl: string, expectedRoleName: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const result = await pool.query<{ currentUser: string }>("SELECT current_user AS \"currentUser\"");
    if (result.rows[0]?.currentUser !== expectedRoleName) throw new Error(`${expectedRoleName} DSN이 기대한 role로 연결되지 않았습니다.`);
  } finally {
    await pool.end();
  }
}

/**
 * `REASSIGN OWNED BY`는 bootstrap superuser가 가진 catalog 객체까지 건드려 fresh
 * PostgreSQL을 깨뜨릴 수 있다. public application schema에 있는 non-extension 객체만
 * 옮겨 기존 R2Studio volume과 빈 CI database를 같은 절차로 다룬다.
 */
async function transferPublicSchemaObjects(pool: pg.Pool, targetRole: string): Promise<void> {
  const [relations, routines, types] = await Promise.all([
    pool.query<OwnershipStatementRow>(
      `SELECT CASE relation.relkind
                WHEN 'S' THEN format('ALTER SEQUENCE %I.%I OWNER TO %I', namespace.nspname, relation.relname, $1::text)
                WHEN 'v' THEN format('ALTER VIEW %I.%I OWNER TO %I', namespace.nspname, relation.relname, $1::text)
                WHEN 'm' THEN format('ALTER MATERIALIZED VIEW %I.%I OWNER TO %I', namespace.nspname, relation.relname, $1::text)
                WHEN 'f' THEN format('ALTER FOREIGN TABLE %I.%I OWNER TO %I', namespace.nspname, relation.relname, $1::text)
                ELSE format('ALTER TABLE %I.%I OWNER TO %I', namespace.nspname, relation.relname, $1::text)
              END AS statement
       FROM pg_class relation
       JOIN pg_namespace namespace ON namespace.oid = relation.relnamespace
       WHERE namespace.nspname = 'public'
         AND relation.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
         AND NOT EXISTS (
           SELECT 1
           FROM pg_depend dependency
           WHERE dependency.classid = 'pg_class'::regclass
             AND dependency.objid = relation.oid
             AND dependency.refclassid = 'pg_extension'::regclass
             AND dependency.deptype = 'e'
         )
       ORDER BY relation.relkind, relation.relname`,
      [targetRole]
    ),
    pool.query<OwnershipStatementRow>(
      `SELECT format(
                'ALTER %s %I.%I(%s) OWNER TO %I',
                CASE routine.prokind
                  WHEN 'p' THEN 'PROCEDURE'
                  WHEN 'a' THEN 'AGGREGATE'
                  ELSE 'FUNCTION'
                END,
                namespace.nspname,
                routine.proname,
                pg_get_function_identity_arguments(routine.oid),
                $1::text
              ) AS statement
       FROM pg_proc routine
       JOIN pg_namespace namespace ON namespace.oid = routine.pronamespace
       WHERE namespace.nspname = 'public'
         AND routine.proname NOT IN (
           'r2studio_authenticate_access_token',
           'r2studio_authentication_ready',
           'r2studio_ensure_bootstrap_access_token',
           'r2studio_ensure_bootstrap_access_token_unbound'
         )
         AND NOT EXISTS (
           SELECT 1
           FROM pg_depend dependency
           WHERE dependency.classid = 'pg_proc'::regclass
             AND dependency.objid = routine.oid
             AND dependency.refclassid = 'pg_extension'::regclass
             AND dependency.deptype = 'e'
         )
       ORDER BY routine.proname, routine.oid`,
      [targetRole]
    ),
    pool.query<OwnershipStatementRow>(
      `SELECT format('ALTER TYPE %I.%I OWNER TO %I', namespace.nspname, type.typname, $1::text) AS statement
       FROM pg_type type
       JOIN pg_namespace namespace ON namespace.oid = type.typnamespace
       WHERE namespace.nspname = 'public'
         AND type.typrelid = 0
         AND type.typtype <> 'b'
         AND NOT EXISTS (
           SELECT 1
           FROM pg_depend dependency
           WHERE dependency.classid = 'pg_type'::regclass
             AND dependency.objid = type.oid
             AND dependency.refclassid = 'pg_extension'::regclass
             AND dependency.deptype = 'e'
         )
       ORDER BY type.typname`,
      [targetRole]
    )
  ]);

  for (const group of [relations.rows, routines.rows, types.rows]) {
    for (const { statement } of group) await pool.query(statement);
  }
}

function quoteIdentifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(value)) throw new Error("허용되지 않은 PostgreSQL identifier입니다.");
  return `"${value}"`;
}

function quoteLiteral(value: string): string {
  if (value.includes("\u0000")) throw new Error("PostgreSQL password에 NUL 문자를 사용할 수 없습니다.");
  return `'${value.replaceAll("'", "''")}'`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await bootstrapDatabaseRoles({
    adminDatabaseUrl: requiredEnvironment("R2STUDIO_DATABASE_ADMIN_URL"),
    apiDatabaseUrl: requiredEnvironment("R2STUDIO_API_DATABASE_URL"),
    bootstrapDatabaseUrl: requiredEnvironment("R2STUDIO_BOOTSTRAP_DATABASE_URL"),
    migratorDatabaseUrl: requiredEnvironment("R2STUDIO_MIGRATOR_DATABASE_URL"),
    workerDatabaseUrl: requiredEnvironment("R2STUDIO_WORKER_DATABASE_URL")
  });
  console.log("R2Studio database runtime roles를 provision했고 ownership을 schema owner로 전환했습니다.");
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name}이 필요합니다.`);
  return value;
}
