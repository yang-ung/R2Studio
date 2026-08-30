import { createHash } from "node:crypto";

export const verifierKeys = ["workspace.file.v1", "npm.typecheck.v1", "npm.test.v1", "npm.build.v1"] as const;
export type VerifierKey = (typeof verifierKeys)[number];

export interface WorkspaceFileVerifierDefinition {
  key: "workspace.file.v1";
  kind: "workspace_file";
  description: string;
}

export interface CommandVerifierDefinition {
  key: Exclude<VerifierKey, "workspace.file.v1">;
  kind: "command";
  description: string;
  command: string;
  args: readonly string[];
  timeoutMs: number;
}

export type VerifierDefinition = WorkspaceFileVerifierDefinition | CommandVerifierDefinition;

const verifierRegistry: Readonly<Record<VerifierKey, VerifierDefinition>> = Object.freeze({
  "workspace.file.v1": { key: "workspace.file.v1", kind: "workspace_file", description: "등록된 workspace 상대 경로의 일반 파일과 SHA-256을 확인한다." },
  "npm.typecheck.v1": { key: "npm.typecheck.v1", kind: "command", description: "모든 batch가 먼저 실행하는 image-owned control-plane profile이다. source tsconfig 없이 TypeScript 검사와 baked reference suite를 실행한다.", command: "r2studio-verifier", args: ["typecheck"], timeoutMs: 120_000 },
  // Docker job은 pids_limit 안에서 test file 동시성을 제한한다. 전체 suite의 정상 실행
  // 예산은 typecheck/build보다 길게 잡되, Worker가 임의 timeout을 주입할 수는 없다.
  "npm.test.v1": { key: "npm.test.v1", kind: "command", description: "image-owned harness가 candidate TypeScript test corpus를 제한된 동시성으로 실행한다. profile baseline과 달리 candidate assertion은 기능 test 신호다.", command: "r2studio-verifier", args: ["test"], timeoutMs: 300_000 },
  "npm.build.v1": { key: "npm.build.v1", kind: "command", description: "image-owned control-plane Vite config와 고정 entry로 build한 뒤 baked reference suite를 실행한다.", command: "r2studio-verifier", args: ["build"], timeoutMs: 120_000 }
});

const registryDigestPayload = Object.values(verifierRegistry)
  .map((definition) => ({ ...definition, args: definition.kind === "command" ? [...definition.args] : [] }))
  .sort((left, right) => left.key.localeCompare(right.key));

export const VERIFIER_REGISTRY_DIGEST = sha256(stableJson(registryDigestPayload));
const verifierDefinitionDigests = new Map<VerifierKey, string>(verifierKeys.map((key) => [key, sha256(stableJson(verifierRegistry[key]))]));
export const MAX_COMMAND_VERIFIER_TIMEOUT_MS = Math.max(...Object.values(verifierRegistry).flatMap((definition) => definition.kind === "command" ? [definition.timeoutMs] : []));

export interface VerifierCatalogItem {
  key: VerifierKey;
  description: string;
  requiresArtifactPath: boolean;
}

export function listVerifierCatalog(): VerifierCatalogItem[] {
  return verifierKeys.map((key) => {
    const definition = verifierRegistry[key];
    return { key, description: definition.description, requiresArtifactPath: definition.kind === "workspace_file" };
  });
}

export function getVerifierDefinition(key: string): VerifierDefinition | undefined {
  return (verifierRegistry as Readonly<Record<string, VerifierDefinition | undefined>>)[key];
}

export function verifierDefinitionDigest(key: string): string | undefined {
  return verifierDefinitionDigests.get(key as VerifierKey);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  throw new Error("verifier 계약에는 JSON 호환 값만 사용할 수 있습니다.");
}
