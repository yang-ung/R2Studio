import type pg from "pg";
import { createHash } from "node:crypto";

export interface BootstrapBindingInput {
  companyId: string;
  displayName: string;
  membershipRole: "owner" | "operator" | "reviewer" | "approver" | "viewer";
  principalKind: "human" | "service";
  principalSubject: string;
  tokenLabel: string;
}

export type BootstrapTokenLifecycleAction = "revoke" | "rotate";

export interface BootstrapTokenLifecycleResult {
  revokedTokenCount: number;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const principalKinds: ReadonlySet<BootstrapBindingInput["principalKind"]> = new Set(["human", "service"]);
const membershipRoles: ReadonlySet<BootstrapBindingInput["membershipRole"]> = new Set(["owner", "operator", "reviewer", "approver", "viewer"]);

/**
 * 장기 bootstrap LOGIN은 이 singleton 이외 tenant/identity로 token을 만들 수 없다.
 * binding 변경 자체는 break-glass superuser에게만 남겨 runtime credential을 권한 경로로 쓰지 않는다.
 */
export async function configureBootstrapAccessBinding(
  pool: Pick<pg.Pool, "connect" | "query">,
  input: BootstrapBindingInput
): Promise<void> {
  const binding = normalizeBinding(input);
  const administrator = await pool.query<{ isSuperuser: boolean }>(
    "SELECT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS \"isSuperuser\""
  );
  if (administrator.rows[0]?.isSuperuser !== true) {
    throw new Error("R2STUDIO_DATABASE_ADMIN_URL은 bootstrap binding을 변경할 수 있는 PostgreSQL superuser여야 합니다.");
  }

  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    await client.query(
      `INSERT INTO public.bootstrap_access_binding (
         binding_key, company_id, principal_subject, display_name, principal_kind, membership_role, token_label, updated_at
       ) VALUES (TRUE, $1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (binding_key) DO UPDATE
         SET company_id = EXCLUDED.company_id,
             principal_subject = EXCLUDED.principal_subject,
             display_name = EXCLUDED.display_name,
             principal_kind = EXCLUDED.principal_kind,
             membership_role = EXCLUDED.membership_role,
             token_label = EXCLUDED.token_label,
             updated_at = now()`,
      [binding.companyId, binding.principalSubject, binding.displayName, binding.principalKind, binding.membershipRole, binding.tokenLabel]
    );
    await client.query("COMMIT");
    transactionOpen = false;
  } catch (error: unknown) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * token 원문을 DB에 남기지 않고 replacement를 먼저 활성화한 뒤 기존 label의 token을
 * 폐기한다. binding의 identity를 다시 잠가, admin script가 임의 principal token을
 * 관리 경로로 삼지 못하게 한다.
 */
export async function rotateBootstrapAccessToken(
  pool: Pick<pg.Pool, "connect" | "query">,
  token: string
): Promise<BootstrapTokenLifecycleResult> {
  const tokenHash = hashOpaqueToken(token);
  return await manageBootstrapAccessTokens(pool, "rotate", tokenHash);
}

/**
 * 긴급 중단은 binding에 속한 현재 active token만 폐기한다. 이후 bootstrap mode는
 * 새 token을 관리자가 rotate하기 전까지 fail-closed로 남는다.
 */
export async function revokeBootstrapAccessTokens(
  pool: Pick<pg.Pool, "connect" | "query">
): Promise<BootstrapTokenLifecycleResult> {
  return await manageBootstrapAccessTokens(pool, "revoke");
}

export function loadBootstrapBindingFromEnvironment(environment: NodeJS.ProcessEnv): BootstrapBindingInput {
  return {
    companyId: requireUuid(environment.R2STUDIO_BOOTSTRAP_COMPANY_ID, "R2STUDIO_BOOTSTRAP_COMPANY_ID"),
    principalSubject: requireText(environment.R2STUDIO_BOOTSTRAP_SUBJECT, "R2STUDIO_BOOTSTRAP_SUBJECT", 255),
    displayName: requireText(environment.R2STUDIO_BOOTSTRAP_DISPLAY_NAME, "R2STUDIO_BOOTSTRAP_DISPLAY_NAME", 255),
    principalKind: requireEnum(environment.R2STUDIO_BOOTSTRAP_PRINCIPAL_KIND, "R2STUDIO_BOOTSTRAP_PRINCIPAL_KIND", principalKinds),
    membershipRole: requireEnum(environment.R2STUDIO_BOOTSTRAP_ROLE, "R2STUDIO_BOOTSTRAP_ROLE", membershipRoles),
    tokenLabel: requireText(environment.R2STUDIO_BOOTSTRAP_TOKEN_LABEL, "R2STUDIO_BOOTSTRAP_TOKEN_LABEL", 120)
  };
}

export function loadBootstrapTokenLifecycleFromEnvironment(environment: NodeJS.ProcessEnv): {
  action: BootstrapTokenLifecycleAction;
  token?: string;
} {
  const action = environment.R2STUDIO_BOOTSTRAP_TOKEN_ACTION;
  if (action !== "rotate" && action !== "revoke") {
    throw new Error("R2STUDIO_BOOTSTRAP_TOKEN_ACTION은 rotate 또는 revoke여야 합니다.");
  }
  if (action === "revoke") return { action };
  return { action, token: requireOpaqueToken(environment.R2STUDIO_BOOTSTRAP_TOKEN, "R2STUDIO_BOOTSTRAP_TOKEN") };
}

async function manageBootstrapAccessTokens(
  pool: Pick<pg.Pool, "connect" | "query">,
  action: BootstrapTokenLifecycleAction,
  tokenHash?: string
): Promise<BootstrapTokenLifecycleResult> {
  await assertAdministrator(pool);
  const client = await pool.connect();
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    const binding = await loadLockedBinding(client);
    const principal = await client.query<{ principalId: string }>(
      `SELECT principal.id AS "principalId"
         FROM public.auth_principals principal
         JOIN public.company_memberships membership ON membership.principal_id = principal.id
        WHERE principal.kind = $1
          AND principal.subject = $2
          AND principal.display_name = $3
          AND principal.status = 'active'
          AND membership.company_id = $4
          AND membership.role = $5
          AND membership.status = 'active'
        FOR UPDATE OF principal, membership`,
      [binding.principalKind, binding.principalSubject, binding.displayName, binding.companyId, binding.membershipRole]
    );
    const principalId = principal.rows[0]?.principalId;
    if (!principalId) throw new Error("관리자 bootstrap binding과 일치하는 활성 principal/membership이 없습니다.");

    if (action === "rotate") {
      if (!tokenHash) throw new Error("bootstrap token rotation에 token hash가 없습니다.");
      const existing = await client.query<{ expiresAt: Date | null; label: string; principalId: string; status: string }>(
        `SELECT principal_id AS "principalId", label, status, expires_at AS "expiresAt"
           FROM public.api_access_tokens
          WHERE token_hash = $1
          FOR UPDATE`,
        [tokenHash]
      );
      const current = existing.rows[0];
      if (current) {
        if (current.principalId !== principalId || current.label !== binding.tokenLabel) {
          throw new Error("새 bootstrap token hash가 다른 principal 또는 label에 이미 연결되어 있습니다.");
        }
        if (current.status !== "active" || (current.expiresAt !== null && current.expiresAt <= new Date())) {
          throw new Error("revoked 또는 만료된 bootstrap token은 rotation으로 재활성화할 수 없습니다.");
        }
      } else {
        await client.query(
          `INSERT INTO public.api_access_tokens (principal_id, token_hash, label, status)
           VALUES ($1, $2, $3, 'active')`,
          [principalId, tokenHash, binding.tokenLabel]
        );
      }
    }

    const revoked = await client.query(
      `UPDATE public.api_access_tokens
          SET status = 'revoked',
              revoked_at = COALESCE(revoked_at, now()),
              updated_at = now()
        WHERE principal_id = $1
          AND label = $2
          AND status = 'active'
          AND ($3::text IS NULL OR token_hash <> $3)`,
      [principalId, binding.tokenLabel, tokenHash ?? null]
    );
    await client.query("COMMIT");
    transactionOpen = false;
    return { revokedTokenCount: revoked.rowCount ?? 0 };
  } catch (error: unknown) {
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function loadLockedBinding(client: pg.PoolClient): Promise<BootstrapBindingInput> {
  const result = await client.query<{
    companyId: string;
    displayName: string;
    membershipRole: BootstrapBindingInput["membershipRole"];
    principalKind: BootstrapBindingInput["principalKind"];
    principalSubject: string;
    tokenLabel: string;
  }>(
    `SELECT company_id AS "companyId",
            principal_subject AS "principalSubject",
            display_name AS "displayName",
            principal_kind AS "principalKind",
            membership_role AS "membershipRole",
            token_label AS "tokenLabel"
       FROM public.bootstrap_access_binding
      WHERE binding_key = TRUE
      FOR UPDATE`
  );
  const binding = result.rows[0];
  if (!binding) throw new Error("관리자 bootstrap binding이 없습니다.");
  return normalizeBinding(binding);
}

async function assertAdministrator(pool: Pick<pg.Pool, "query">): Promise<void> {
  const administrator = await pool.query<{ isSuperuser: boolean }>(
    "SELECT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS \"isSuperuser\""
  );
  if (administrator.rows[0]?.isSuperuser !== true) {
    throw new Error("R2STUDIO_DATABASE_ADMIN_URL은 bootstrap binding 또는 token lifecycle을 변경할 수 있는 PostgreSQL superuser여야 합니다.");
  }
}

function normalizeBinding(input: BootstrapBindingInput): BootstrapBindingInput {
  return {
    companyId: requireUuid(input.companyId, "companyId"),
    principalSubject: requireText(input.principalSubject, "principalSubject", 255),
    displayName: requireText(input.displayName, "displayName", 255),
    principalKind: requireEnum(input.principalKind, "principalKind", principalKinds),
    membershipRole: requireEnum(input.membershipRole, "membershipRole", membershipRoles),
    tokenLabel: requireText(input.tokenLabel, "tokenLabel", 120)
  };
}

function requireUuid(value: string | undefined, name: string): string {
  if (typeof value !== "string" || !uuidPattern.test(value)) throw new Error(`${name}은 UUID여야 합니다.`);
  return value.toLowerCase();
}

function requireText(value: string | undefined, name: string, maxLength: number): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || normalized.length > maxLength) throw new Error(`${name}은 비어 있지 않은 ${maxLength}자 이하 문자열이어야 합니다.`);
  return normalized;
}

function requireEnum<T extends string>(value: string | undefined, name: string, allowed: ReadonlySet<T>): T {
  if (typeof value !== "string" || !allowed.has(value as T)) throw new Error(`${name} 값이 올바르지 않습니다.`);
  return value as T;
}

function requireOpaqueToken(value: string | undefined, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096 || /\s/u.test(value)) {
    throw new Error(`${name}은 비어 있지 않은 단일 opaque 값이어야 합니다.`);
  }
  return value;
}

function hashOpaqueToken(token: string): string {
  return createHash("sha256").update(requireOpaqueToken(token, "bootstrap token"), "utf8").digest("hex");
}
