import type pg from "pg";

export type BootstrapLoginLifecycleAction = "disable" | "enable";

export interface BootstrapLoginLifecycleInput {
  readonly action: BootstrapLoginLifecycleAction;
  readonly password?: string;
}

export interface BootstrapLoginLifecycleResult {
  readonly action: BootstrapLoginLifecycleAction;
  readonly priorLoginEnabled: boolean;
}

const bootstrapRole = "r2studio_bootstrap";

/**
 * bootstrap identity가 만든 access token이 이미 정상 동작하는지를 먼저 확인해,
 * DB LOGIN을 끄는 maintenance가 운영자의 마지막 API 접근까지 함께 끊지 않게 한다.
 */
export async function manageBootstrapLogin(
  pool: Pick<pg.Pool, "connect" | "query">,
  input: BootstrapLoginLifecycleInput
): Promise<BootstrapLoginLifecycleResult> {
  const lifecycle = normalizeLifecycleInput(input);
  await assertAdministrator(pool);
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await assertUsableBootstrapAccess(client);
    const role = await client.query<{ canLogin: boolean }>(
      "SELECT rolcanlogin AS \"canLogin\" FROM pg_roles WHERE rolname = 'r2studio_bootstrap'"
    );
    const priorLoginEnabled = role.rows[0]?.canLogin;
    if (priorLoginEnabled === undefined) throw new Error("r2studio_bootstrap role을 찾을 수 없습니다.");

    if (lifecycle.action === "disable") {
      await assertNoBootstrapSessions(client);
      await client.query("ALTER ROLE r2studio_bootstrap NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 1");
    } else {
      const password = lifecycle.password;
      if (!password) throw new Error("bootstrap LOGIN 재활성화에 새 비밀번호가 없습니다.");
      await client.query(`ALTER ROLE r2studio_bootstrap LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT CONNECTION LIMIT 1 PASSWORD ${quoteLiteral(password)}`);
    }
    await client.query("COMMIT");
    transactionOpen = false;
    return { action: lifecycle.action, priorLoginEnabled };
  } catch (error: unknown) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function loadBootstrapLoginLifecycleFromEnvironment(environment: NodeJS.ProcessEnv): BootstrapLoginLifecycleInput {
  const action = environment.R2STUDIO_BOOTSTRAP_LOGIN_ACTION;
  if (action !== "disable" && action !== "enable") {
    throw new Error("R2STUDIO_BOOTSTRAP_LOGIN_ACTION은 disable 또는 enable이어야 합니다.");
  }
  if (action === "disable") return { action };
  return { action, password: requireNewBootstrapPassword(environment.R2STUDIO_BOOTSTRAP_LOGIN_PASSWORD) };
}

async function assertAdministrator(pool: Pick<pg.Pool, "query">): Promise<void> {
  const result = await pool.query<{ isSuperuser: boolean }>(
    "SELECT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS \"isSuperuser\""
  );
  if (result.rows[0]?.isSuperuser !== true) {
    throw new Error("R2STUDIO_DATABASE_ADMIN_URL은 bootstrap LOGIN lifecycle을 변경할 수 있는 PostgreSQL superuser여야 합니다.");
  }
}

async function assertUsableBootstrapAccess(client: pg.PoolClient): Promise<void> {
  const result = await client.query<{ tokenId: string }>(
    `SELECT token.id AS "tokenId"
       FROM public.bootstrap_access_binding binding
       JOIN public.auth_principals principal
         ON principal.subject = binding.principal_subject
        AND principal.display_name = binding.display_name
        AND principal.kind = binding.principal_kind
        AND principal.status = 'active'
       JOIN public.company_memberships membership
         ON membership.principal_id = principal.id
        AND membership.company_id = binding.company_id
        AND membership.role = binding.membership_role
        AND membership.status = 'active'
       JOIN public.api_access_tokens token
         ON token.principal_id = principal.id
        AND token.label = binding.token_label
        AND token.status = 'active'
        AND (token.expires_at IS NULL OR token.expires_at > now())
      WHERE binding.binding_key = TRUE
      FOR UPDATE OF binding, principal, membership, token`
  );
  if (!result.rows[0]?.tokenId) {
    throw new Error("bootstrap LOGIN을 전환하기 전에 singleton binding과 일치하는 활성 access token을 준비해야 합니다.");
  }
}

async function assertNoBootstrapSessions(client: pg.PoolClient): Promise<void> {
  const result = await client.query<{ pid: number }>(
    "SELECT pid FROM pg_stat_activity WHERE usename = 'r2studio_bootstrap' AND pid <> pg_backend_pid()"
  );
  if (result.rows.length > 0) {
    throw new Error("활성 r2studio_bootstrap session이 있어 LOGIN을 폐기할 수 없습니다. one-shot bootstrap job 종료를 확인하세요.");
  }
}

function normalizeLifecycleInput(input: BootstrapLoginLifecycleInput): BootstrapLoginLifecycleInput {
  if (input.action === "disable") return { action: "disable" };
  if (input.action === "enable") return { action: "enable", password: requireNewBootstrapPassword(input.password) };
  throw new Error("bootstrap LOGIN lifecycle action이 올바르지 않습니다.");
}

function requireNewBootstrapPassword(value: string | undefined): string {
  if (typeof value !== "string" || value.length < 32 || value.length > 4_096 || /\s/u.test(value)) {
    throw new Error("R2STUDIO_BOOTSTRAP_LOGIN_PASSWORD는 공백 없는 32~4096자 새 비밀번호여야 합니다.");
  }
  return value;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
