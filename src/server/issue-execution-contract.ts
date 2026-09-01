import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type pg from "pg";
import { z } from "zod";

export const executionToolValues = ["filesystem", "git", "test", "web"] as const;
export type ExecutionTool = (typeof executionToolValues)[number];
export const executionDeliveryModeValues = ["evidence_only", "candidate_required"] as const;
export type ExecutionDeliveryMode = (typeof executionDeliveryModeValues)[number];

const workspaceRelativePathSchema = z.string().trim().min(1).max(500).superRefine((value, context) => {
  const segments = value.split("/");
  if (isAbsolute(value) || value.includes("\\") || value.startsWith("~") || segments.some((segment) => segment === "" || segment === "..")) {
    context.addIssue({ code: "custom", message: "scope 경로는 workspace 기준의 안전한 상대 경로여야 합니다." });
  }
});

const uniqueValues = (values: readonly string[]): boolean => new Set(values).size === values.length;
const isSameOrDescendant = (candidate: string, parent: string): boolean => parent === "." || candidate === parent || candidate.startsWith(`${parent}/`);

const executionContractBaseSchema = z.object({
  scope: z.object({
    includePaths: z.array(workspaceRelativePathSchema).min(1).max(40),
    excludePaths: z.array(workspaceRelativePathSchema).max(40).default([]),
    summary: z.string().trim().min(10).max(2_000)
  }).strict(),
  allowedTools: z.array(z.enum(executionToolValues)).min(1).max(executionToolValues.length),
  riskClass: z.enum(["low", "medium", "high"]),
  budget: z.object({
    maxIterations: z.number().int().min(1).max(100),
    maxRuntimeSeconds: z.number().int().min(30).max(7_200),
    maxCostCents: z.number().int().min(0).max(1_000_000),
    maxFailures: z.number().int().min(1).max(100),
    maxExternalActions: z.number().int().min(0).max(100)
  }).strict(),
  stopConditions: z.object({
    stopOnScopeViolation: z.literal(true),
    stopOnSensitiveInput: z.literal(true),
    stopOnApprovalRequired: z.literal(true),
    stopOnVerifierConflict: z.literal(true)
  }).strict(),
  rollbackPlan: z.object({
    strategy: z.enum(["git_revert", "manual", "not_applicable"]),
    instructions: z.string().trim().min(3).max(5_000)
  }).strict(),
  escalationOwner: z.string().trim().min(3).max(180)
}).strict();

const collaborationPlanSchema = z.array(z.object({
  toAgentSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/),
  kind: z.enum(["review", "reuse", "consultation"]),
  message: z.string().trim().min(3).max(2_000)
}).strict()).max(3).default([]);

type ExecutionContractBase = z.output<typeof executionContractBaseSchema>;

function validateExecutionContract(contract: ExecutionContractBase, context: z.RefinementCtx): void {
  if (!uniqueValues(contract.scope.includePaths)) context.addIssue({ code: "custom", path: ["scope", "includePaths"], message: "scope includePaths에 중복 경로가 있습니다." });
  if (!uniqueValues(contract.scope.excludePaths)) context.addIssue({ code: "custom", path: ["scope", "excludePaths"], message: "scope excludePaths에 중복 경로가 있습니다." });
  if (!uniqueValues(contract.allowedTools)) context.addIssue({ code: "custom", path: ["allowedTools"], message: "allowedTools에 중복 도구가 있습니다." });
  if (contract.budget.maxFailures > contract.budget.maxIterations) context.addIssue({ code: "custom", path: ["budget", "maxFailures"], message: "maxFailures는 maxIterations 이하이어야 합니다." });
  for (const excluded of contract.scope.excludePaths) {
    if (contract.scope.includePaths.some((included) => isSameOrDescendant(included, excluded))) {
      context.addIssue({ code: "custom", path: ["scope", "excludePaths"], message: "excludePaths는 includePaths 전체를 제외할 수 없습니다." });
      break;
    }
  }
}

/** deliveryMode가 없던 snapshot은 migration 뒤에도 원래 SHA-256으로 읽어야 한다. */
const legacyExecutionContractInputSchema = executionContractBaseSchema.superRefine(validateExecutionContract);
const executionContractV2BaseSchema = executionContractBaseSchema.extend({
  deliveryMode: z.enum(executionDeliveryModeValues)
});
const executionContractV2InputSchema = executionContractV2BaseSchema.superRefine(validateExecutionContract);

export const executionContractInputSchema = executionContractV2BaseSchema.extend({
  collaborationPlan: collaborationPlanSchema
}).superRefine(validateExecutionContract);

export type ExecutionContract = z.output<typeof executionContractInputSchema>;
type ExecutionContractV2 = z.output<typeof executionContractV2InputSchema>;
type LegacyExecutionContract = z.output<typeof legacyExecutionContractInputSchema>;

export interface StoredExecutionContract {
  revision: number;
  digest: string;
  contract: ExecutionContract;
  formatVersion: 1 | 2 | 3;
  createdAt: Date;
}

type Queryable = pg.Pool | pg.PoolClient;

interface ContractRow {
  revision: number;
  scope: unknown;
  allowedTools: unknown;
  riskClass: unknown;
  maxIterations: unknown;
  maxRuntimeSeconds: unknown;
  maxCostCents: unknown;
  maxFailures: unknown;
  maxExternalActions: unknown;
  stopConditions: unknown;
  rollbackStrategy: unknown;
  rollbackInstructions: unknown;
  escalationOwner: unknown;
  deliveryMode: unknown;
  collaborationPlan: unknown;
  digest: string;
  createdAt: Date;
}

export function executionContractDigest(contract: ExecutionContract): string {
  return sha256(stableJson(normalizeExecutionContract(contract)));
}

/**
 * 기존 DB snapshot의 무결성 검증 전용이다. 새 계약을 이 형식으로 저장하면 delivery
 * mode가 digest에서 빠져 산출물 정책이 약화될 수 있으므로 insert 경로에서는 사용하지 않는다.
 */
function legacyExecutionContractDigest(contract: LegacyExecutionContract): string {
  return sha256(stableJson(normalizeLegacyExecutionContract(contract)));
}

function executionContractV2Digest(contract: ExecutionContractV2): string {
  return sha256(stableJson(normalizeExecutionContractV2(contract)));
}

export function executionContractForResponse(contract: ExecutionContract): ExecutionContract {
  return contract;
}

export async function loadIssueExecutionContract(client: Queryable, issueId: string, revision: number | null): Promise<StoredExecutionContract | undefined> {
  if (!revision) return undefined;
  const result = await client.query<ContractRow>(
    `SELECT execution_contract_revision AS "revision", scope, allowed_tools AS "allowedTools", risk_class AS "riskClass",
            max_iterations AS "maxIterations", max_runtime_seconds AS "maxRuntimeSeconds", max_cost_cents AS "maxCostCents",
            max_failures AS "maxFailures", max_external_actions AS "maxExternalActions", stop_conditions AS "stopConditions",
            rollback_strategy AS "rollbackStrategy", rollback_instructions AS "rollbackInstructions", escalation_owner AS "escalationOwner",
            delivery_mode AS "deliveryMode", collaboration_plan AS "collaborationPlan", contract_sha256 AS "digest", created_at AS "createdAt"
     FROM issue_execution_contracts
     WHERE issue_id = $1 AND execution_contract_revision = $2`,
    [issueId, revision]
  );
  const row = result.rows[0];
  if (!row) return undefined;
  const baseContract = {
    scope: row.scope,
    allowedTools: row.allowedTools,
    riskClass: row.riskClass,
    budget: {
      maxIterations: row.maxIterations,
      maxRuntimeSeconds: row.maxRuntimeSeconds,
      maxCostCents: row.maxCostCents,
      maxFailures: row.maxFailures,
      maxExternalActions: row.maxExternalActions
    },
    stopConditions: row.stopConditions,
    rollbackPlan: { strategy: row.rollbackStrategy, instructions: row.rollbackInstructions },
    escalationOwner: row.escalationOwner
  };
  if (row.deliveryMode === null) {
    const parsed = legacyExecutionContractInputSchema.safeParse(baseContract);
    if (!parsed.success) throw new Error(`Issue 실행 계약 ${issueId}/${revision}이 저장 형식과 맞지 않습니다: ${parsed.error.issues.map((issue) => issue.message).join(" ")}`);
    if (legacyExecutionContractDigest(parsed.data) !== row.digest) throw new Error(`Issue 실행 계약 ${issueId}/${revision}의 SHA-256 무결성이 일치하지 않습니다.`);
    return {
      revision: row.revision,
      digest: row.digest,
      contract: { ...parsed.data, deliveryMode: "evidence_only", collaborationPlan: [] },
      formatVersion: 1,
      createdAt: row.createdAt
    };
  }
  const v2Contract = { ...baseContract, deliveryMode: row.deliveryMode };
  if (row.collaborationPlan === null) {
    const parsed = executionContractV2InputSchema.safeParse(v2Contract);
    if (!parsed.success) throw new Error(`Issue 실행 계약 ${issueId}/${revision}이 저장 형식과 맞지 않습니다: ${parsed.error.issues.map((issue) => issue.message).join(" ")}`);
    if (executionContractV2Digest(parsed.data) !== row.digest) throw new Error(`Issue 실행 계약 ${issueId}/${revision}의 SHA-256 무결성이 일치하지 않습니다.`);
    return { revision: row.revision, digest: row.digest, contract: { ...parsed.data, collaborationPlan: [] }, formatVersion: 2, createdAt: row.createdAt };
  }
  const parsed = executionContractInputSchema.safeParse({ ...v2Contract, collaborationPlan: row.collaborationPlan });
  if (!parsed.success) throw new Error(`Issue 실행 계약 ${issueId}/${revision}이 저장 형식과 맞지 않습니다: ${parsed.error.issues.map((issue) => issue.message).join(" ")}`);
  if (executionContractDigest(parsed.data) !== row.digest) throw new Error(`Issue 실행 계약 ${issueId}/${revision}의 SHA-256 무결성이 일치하지 않습니다.`);
  return { revision: row.revision, digest: row.digest, contract: parsed.data, formatVersion: 3, createdAt: row.createdAt };
}

export async function insertIssueExecutionContract(client: pg.PoolClient, input: { issueId: string; revision: number; contract: ExecutionContract }): Promise<StoredExecutionContract> {
  const digest = executionContractDigest(input.contract);
  const inserted = await client.query<{ createdAt: Date }>(
    `INSERT INTO issue_execution_contracts (
       issue_id, execution_contract_revision, scope, allowed_tools, risk_class,
       max_iterations, max_runtime_seconds, max_cost_cents, max_failures, max_external_actions,
       stop_conditions, rollback_strategy, rollback_instructions, escalation_owner, delivery_mode, collaboration_plan, contract_sha256
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     RETURNING created_at AS "createdAt"`,
    [
      input.issueId,
      input.revision,
      JSON.stringify(input.contract.scope),
      JSON.stringify(input.contract.allowedTools),
      input.contract.riskClass,
      input.contract.budget.maxIterations,
      input.contract.budget.maxRuntimeSeconds,
      input.contract.budget.maxCostCents,
      input.contract.budget.maxFailures,
      input.contract.budget.maxExternalActions,
      JSON.stringify(input.contract.stopConditions),
      input.contract.rollbackPlan.strategy,
      input.contract.rollbackPlan.instructions,
      input.contract.escalationOwner,
      input.contract.deliveryMode,
      JSON.stringify(input.contract.collaborationPlan),
      digest
    ]
  );
  const createdAt = inserted.rows[0]?.createdAt;
  if (!createdAt) throw new Error("Issue 실행 계약 snapshot을 저장하지 못했습니다.");
  return { revision: input.revision, digest, contract: input.contract, formatVersion: 3, createdAt };
}

function normalizeExecutionContract(contract: ExecutionContract): ExecutionContract {
  return {
    ...contract,
    scope: {
      ...contract.scope,
      includePaths: [...contract.scope.includePaths].sort(),
      excludePaths: [...contract.scope.excludePaths].sort()
    },
    allowedTools: [...contract.allowedTools].sort() as ExecutionTool[],
    collaborationPlan: [...contract.collaborationPlan].sort((left, right) => `${left.toAgentSlug}\u0000${left.kind}\u0000${left.message}`.localeCompare(`${right.toAgentSlug}\u0000${right.kind}\u0000${right.message}`))
  };
}

function normalizeExecutionContractV2(contract: ExecutionContractV2): ExecutionContractV2 {
  return {
    ...contract,
    scope: {
      ...contract.scope,
      includePaths: [...contract.scope.includePaths].sort(),
      excludePaths: [...contract.scope.excludePaths].sort()
    },
    allowedTools: [...contract.allowedTools].sort() as ExecutionTool[]
  };
}

function normalizeLegacyExecutionContract(contract: LegacyExecutionContract): LegacyExecutionContract {
  return {
    ...contract,
    scope: {
      ...contract.scope,
      includePaths: [...contract.scope.includePaths].sort(),
      excludePaths: [...contract.scope.excludePaths].sort()
    },
    allowedTools: [...contract.allowedTools].sort() as ExecutionTool[]
  };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
