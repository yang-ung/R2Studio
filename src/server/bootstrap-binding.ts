import type pg from "pg";

export interface BootstrapBindingInput {
  companyId: string;
  displayName: string;
  membershipRole: "owner" | "operator" | "reviewer" | "approver" | "viewer";
  principalKind: "human" | "service";
  principalSubject: string;
  tokenLabel: string;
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
