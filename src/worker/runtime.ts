import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";
import OpenAI from "openai";
import { z } from "zod";
import { httpRuntimeFetchOptions, validateHttpRuntimeEndpoint, type ValidatedHttpRuntimeEndpoint } from "./egress-policy.js";
import { createRunnerClientFromEnvironment, type RunnerClient } from "./runner-client.js";
import { DEFAULT_WORKSPACE_ROOT_KEY, WorkspacePolicyError, ensureWorkspaceReference, resolveWorkspaceReference, type ResolvedWorkspaceReference, type WorkspaceReference } from "./workspace-policy.js";
import { redactText, redactValue } from "../shared/redaction.js";

export const runtimeResultSchema = z.object({
  summary: z.string().min(1).max(10_000),
  taskPatch: z.object({ status: z.enum(["todo", "in_progress", "blocked", "in_review", "done", "needs_approval", "failed"]).optional(), nextAction: z.string().min(3).max(1_000).optional() }).optional(),
  checkpoint: z.object({ artifacts: z.array(z.string().min(1).max(500).refine(isSafeCheckpointArtifactReference, "checkpoint artifact는 안전한 workspace 상대 경로 또는 query 없는 HTTPS URL이어야 합니다.")).max(30).default([]), verification: z.array(z.string().min(1).max(1_000)).max(30).default([]), blockers: z.array(z.string().min(1).max(1_000)).max(20).default([]), nextAction: z.string().min(3).max(1_000) }).optional(),
  memoryCandidates: z.array(z.object({ title: z.string().min(3).max(180), claim: z.string().min(10).max(5_000), evidence: z.string().min(5).max(5_000), reuseWhen: z.string().min(5).max(2_000), confidence: z.number().min(0).max(1), visibility: z.enum(["personal", "shared"]).default("personal") })).max(8).optional(),
  collaborationRequests: z.array(z.object({
    toAgentSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/),
    kind: z.enum(["review", "reuse", "consultation"]),
    message: z.string().min(3).max(2_000)
  })).max(3).optional(),
  issueProposals: z.array(z.object({
    localId: z.string().regex(/^T[0-9]{2}$/),
    title: z.string().min(3).max(180),
    description: z.string().min(20).max(5_000),
    assigneeSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/),
    priority: z.number().int().min(1).max(5),
    acceptanceCriteria: z.array(z.string().min(10).max(1_000)).min(1).max(5),
    dependsOn: z.array(z.string().regex(/^T[0-9]{2}$/)).max(40)
  }).strict()).max(40).optional(),
  learningCandidates: z.array(z.discriminatedUnion("targetKind", [
    z.object({ targetKind: z.literal("memory"), scope: z.enum(["issue", "project", "company"]), title: z.string().min(3).max(180), rationale: z.string().min(10).max(5_000), expectedOutcome: z.string().min(10).max(2_000), payload: z.object({ claim: z.string().min(10).max(5_000), evidence: z.string().min(5).max(5_000), reuseWhen: z.string().min(5).max(2_000), confidence: z.number().min(0).max(1), visibility: z.enum(["personal", "shared"]).default("shared") }).strict() }),
    z.object({ targetKind: z.literal("prompt_profile"), scope: z.enum(["project", "company"]), title: z.string().min(3).max(180), rationale: z.string().min(10).max(5_000), expectedOutcome: z.string().min(10).max(2_000), payload: z.object({ targetAgentSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), roleTemplateName: z.string().min(2).max(120), roleTemplateMarkdown: z.string().min(10).max(50_000), agentOverlayMarkdown: z.string().max(50_000).default("") }).strict() }),
    z.object({ targetKind: z.literal("skill"), scope: z.enum(["project", "company"]), title: z.string().min(3).max(180), rationale: z.string().min(10).max(5_000), expectedOutcome: z.string().min(10).max(2_000), payload: z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), description: z.string().min(10).max(1_000), contentMarkdown: z.string().min(20).max(50_000), scopeRef: z.string().max(100).nullable().default(null), targetAgentSlugs: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/)).min(1).max(12) }).strict() }),
    z.object({ targetKind: z.literal("subagent_spec"), scope: z.enum(["project", "company"]), title: z.string().min(3).max(180), rationale: z.string().min(10).max(5_000), expectedOutcome: z.string().min(10).max(2_000), payload: z.object({ targetAgentSlug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), instructionsMarkdown: z.string().min(20).max(50_000), invocationWhen: z.string().min(10).max(2_000) }).strict() })
  ])).max(4).optional()
});
export type RuntimeResult = z.infer<typeof runtimeResultSchema>;
export interface RuntimeAgent { id: string; slug: string; name: string; role: string; runtimeType: "deterministic" | "openai_responses" | "codex_cli" | "http"; model: string | null; workspacePath: string | null; workspaceRootKey?: string | null; workspaceRelativePath?: string | null; codexHomePath: string | null; maxRuntimeSeconds: number; maxMonthlyCents: number; monthlySpendCents: number; estimatedRunCents: number; allowedTools: string[]; }
export interface RuntimeInvocation { prompt: string; agent: RuntimeAgent; task: unknown; wiki: unknown[]; skills: unknown[]; signal?: AbortSignal; }
export interface LlmRuntime { run(input: RuntimeInvocation): Promise<RuntimeResult>; }

const CODEX_TERMINATION_GRACE_MS = 250;
const CODEX_CLOSE_GRACE_MS = 1_000;
const LOCAL_CODEX_OAUTH_FLAG = "R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL";
const LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_FLAG = "R2STUDIO_LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_EXPERIMENTAL";
const LOCAL_CODEX_OAUTH_DEFAULT_MODEL = "gpt-5.3-codex-spark";
export const CODEX_EXECUTION_BRIDGE_URL_ENV = "R2STUDIO_CODEX_EXECUTION_BRIDGE_URL";
export const CODEX_EXECUTION_BRIDGE_TOKEN_ENV = "R2STUDIO_CODEX_EXECUTION_BRIDGE_TOKEN";
const CODEX_EXECUTION_BRIDGE_TOKEN_MIN_BYTES = 32;

export function codexRunDirectoryPrefix(slug: string): string {
  // DB 외부 입력이 임시 디렉터리의 부모를 바꾸지 못하게 ASCII basename으로 축소한다.
  const safeSlug = slug.slice(0, 256).normalize("NFKC").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  return join(tmpdir(), `r2studio-${safeSlug || "agent"}-`);
}

export function isSafeCheckpointArtifactReference(reference: string): boolean {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(reference)) return isSafeHttpsArtifactUrl(reference);
  if (reference.includes("\\") || reference.includes("\0") || isAbsolute(reference) || posix.isAbsolute(reference) || win32.isAbsolute(reference)) return false;
  const segments = reference.split("/");
  return segments.length > 0 && segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function isSafeHttpsArtifactUrl(reference: string): boolean {
  try {
    const url = new URL(reference);
    return url.protocol === "https:" && url.hostname.length > 0 && url.username.length === 0 && url.password.length === 0 && url.search.length === 0 && url.hash.length === 0;
  } catch {
    return false;
  }
}

export function workspaceReferenceForAgent(agent: Pick<RuntimeAgent, "slug" | "workspacePath" | "workspaceRootKey" | "workspaceRelativePath">): WorkspaceReference {
  const hasRootKey = agent.workspaceRootKey !== null && agent.workspaceRootKey !== undefined;
  const hasRelativePath = agent.workspaceRelativePath !== null && agent.workspaceRelativePath !== undefined;
  if (hasRootKey !== hasRelativePath) {
    throw new WorkspacePolicyError("REFERENCE_INVALID", "workspace rootKey와 relativePath는 함께 설정되어야 합니다.");
  }
  if (hasRootKey && hasRelativePath) {
    if (typeof agent.workspaceRootKey !== "string" || typeof agent.workspaceRelativePath !== "string") {
      throw new WorkspacePolicyError("REFERENCE_INVALID", "workspace reference 형식이 올바르지 않습니다.");
    }
    return { rootKey: agent.workspaceRootKey, relativePath: agent.workspaceRelativePath };
  }
  if (agent.workspacePath !== null) {
    throw new WorkspacePolicyError("REFERENCE_INVALID", "논리 workspace reference가 없는 legacy workspace_path는 실행할 수 없습니다.");
  }
  return { rootKey: DEFAULT_WORKSPACE_ROOT_KEY, relativePath: `${agent.slug}/workspace` };
}

export async function ensureRuntimeWorkspace(agent: Pick<RuntimeAgent, "slug" | "workspacePath" | "workspaceRootKey" | "workspaceRelativePath">): Promise<ResolvedWorkspaceReference> {
  const workspace = await ensureWorkspaceReference(workspaceReferenceForAgent(agent));
  assertResolvedWorkspaceMatchesAgent(agent, workspace);
  return workspace;
}

export async function resolveRuntimeWorkspace(agent: Pick<RuntimeAgent, "slug" | "workspacePath" | "workspaceRootKey" | "workspaceRelativePath">): Promise<ResolvedWorkspaceReference> {
  const workspace = await resolveWorkspaceReference(workspaceReferenceForAgent(agent));
  assertResolvedWorkspaceMatchesAgent(agent, workspace);
  return workspace;
}

function assertResolvedWorkspaceMatchesAgent(
  agent: Pick<RuntimeAgent, "workspacePath">,
  workspace: ResolvedWorkspaceReference
): void {
  if (agent.workspacePath !== null && agent.workspacePath !== workspace.path) {
    throw new WorkspacePolicyError("SYMLINK_ESCAPE", "Runtime에 전달된 workspace path가 승인된 logical workspace와 일치하지 않습니다.");
  }
}

export class OpenAIResponsesRuntime implements LlmRuntime {
  private readonly client: Pick<OpenAI, "responses">;
  public constructor(apiKey = process.env.OPENAI_API_KEY, client?: Pick<OpenAI, "responses">) { if (!apiKey && !client) throw new Error("OPENAI_API_KEY가 필요합니다."); this.client = client ?? new OpenAI({ apiKey: apiKey!, baseURL: "https://api.openai.com/v1" }); }
  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    if (!input.agent.model) throw new Error(`${input.agent.slug}에 OpenAI model 설정이 필요합니다.`);
    const response = await this.client.responses.create({ model: input.agent.model, instructions: "반드시 지정된 JSON 객체만 반환한다. Markdown fence나 부가 설명을 쓰지 않는다.", input: input.prompt, max_output_tokens: 8_000 }, { signal: runtimeAbortSignal(input) });
    return runtimeResultSchema.parse(JSON.parse(response.output_text));
  }
}

export class CodexCliRuntime implements LlmRuntime {
  public constructor(private readonly executable = process.env.CODEX_EXECUTABLE ?? "codex") {}
  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    const workspace = (await ensureRuntimeWorkspace(input.agent)).path;
    // Codex 상태도 승인된 workspace 안에 두어 legacy codex_home_path가 별도 쓰기 경로가 되지 않게 한다.
    const codexHome = join(workspace, ".r2studio-codex-home");
    await mkdir(codexHome, { recursive: true });
    const runDirectory = await mkdtemp(codexRunDirectoryPrefix(input.agent.slug));
    let executionFailure: unknown;
    try {
      const schemaPath = join(runDirectory, "heartbeat.schema.json"); const outputPath = join(runDirectory, "result.json");
      await writeFile(schemaPath, JSON.stringify(runtimeResultJsonSchema()), "utf8");
      const args = ["exec", "--ignore-user-config", "--json", "--cd", workspace, "--sandbox", sandboxFor(input.agent.allowedTools), "--output-schema", schemaPath, "--output-last-message", outputPath, "--skip-git-repo-check"];
      // 네트워크는 명시적으로 web 권한을 받은 조사 업무에만 열어, 파일 작업 권한이 곧 외부 접근 권한이 되지 않게 한다.
      if (input.agent.allowedTools.includes("web")) args.push("-c", "sandbox_workspace_write.network_access=true");
      if (input.agent.model) args.push("--model", input.agent.model);
      args.push(input.prompt);
      let stdout = "";
      try { stdout = await runCodex(this.executable, args, workspace, codexHome, input.agent.maxRuntimeSeconds, input.signal); }
      catch (error: unknown) { throw new Error(`Codex CLI 실행 실패: ${formatProcessError(error)}`); }
      try { return completeCodexResult(runtimeResultSchema.parse(JSON.parse(await readFile(outputPath, "utf8"))), input); }
      catch (error: unknown) {
        const candidate = extractJsonObject(stdout);
        if (candidate) return completeCodexResult(runtimeResultSchema.parse(candidate), input);
        throw new Error(redactText(`Codex CLI가 구조화된 결과를 남기지 않았습니다: ${error instanceof Error ? error.message : String(error)} | stdout=${stdout.trim().slice(-2_000) || "(비어 있음)"}`));
      }
    } catch (error: unknown) {
      executionFailure = error;
      throw error;
    } finally {
      try {
        await rm(runDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (cleanupError: unknown) {
        if (executionFailure !== undefined) {
          throw new AggregateError([executionFailure, cleanupError], "Codex CLI 실행과 임시 실행 디렉터리 정리에 모두 실패했습니다.");
        }
        throw new Error(`Codex 임시 실행 디렉터리를 정리하지 못했습니다: ${formatProcessError(cleanupError)}`);
      }
    }
  }
}

/**
 * 이 경로는 host의 로그인 세션을 container/runner로 복사하지 않고, 명시적으로 켠
 * 개발 workstation에서만 host OAuth를 사용한다. 기본은 read-only이며, 별도 write
 * 플래그를 명시한 경우에도 Codex sandbox가 현재 논리 workspace 밖 쓰기를 막는다.
 */
export class LocalCodexOauthReadOnlyRuntime implements LlmRuntime {
  public constructor(private readonly executable = process.env.CODEX_EXECUTABLE ?? "codex") {}

  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    const workspace = (await resolveRuntimeWorkspace(input.agent)).path;
    const runDirectory = await mkdtemp(codexRunDirectoryPrefix(input.agent.slug));
    let executionFailure: unknown;
    try {
      const schemaPath = join(runDirectory, "heartbeat.schema.json");
      const outputPath = join(runDirectory, "result.json");
      await writeFile(schemaPath, JSON.stringify(runtimeResultJsonSchema()), "utf8");
      const args = [
        "exec", "--ephemeral", "--ignore-user-config", "--json", "--cd", workspace,
        "--sandbox", localCodexOauthWorkspaceWriteExperimentalEnabled() ? "workspace-write" : "read-only", "--output-schema", schemaPath, "--output-last-message", outputPath,
        "--skip-git-repo-check", "--model", input.agent.model ?? LOCAL_CODEX_OAUTH_DEFAULT_MODEL, input.prompt
      ];
      let stdout = "";
      try {
        // CODEX_HOME을 넘기지 않아 host login의 location을 바꾸지 않는다. --ephemeral은 run state를 남기지 않는다.
        stdout = await runCodex(this.executable, args, workspace, undefined, input.agent.maxRuntimeSeconds, input.signal);
      } catch (error: unknown) {
        throw new Error(`로컬 Codex OAuth 읽기 전용 실행 실패: ${formatProcessError(error)}`);
      }
      try {
        return completeCodexResult(runtimeResultSchema.parse(JSON.parse(await readFile(outputPath, "utf8"))), input);
      } catch (error: unknown) {
        const candidate = extractJsonObject(stdout);
        if (candidate) return completeCodexResult(runtimeResultSchema.parse(candidate), input);
        throw new Error(redactText(`로컬 Codex OAuth가 구조화된 결과를 남기지 않았습니다: ${error instanceof Error ? error.message : String(error)} | stdout=${stdout.trim().slice(-2_000) || "(비어 있음)"}`));
      }
    } catch (error: unknown) {
      executionFailure = error;
      throw error;
    } finally {
      try {
        await rm(runDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch (cleanupError: unknown) {
        if (executionFailure !== undefined) throw new AggregateError([executionFailure, cleanupError], "로컬 Codex OAuth 실행과 임시 실행 디렉터리 정리에 모두 실패했습니다.");
        throw new Error(`로컬 Codex OAuth 임시 실행 디렉터리를 정리하지 못했습니다: ${formatProcessError(cleanupError)}`);
      }
    }
  }
}

/**
 * Worker는 Codex binary를 직접 실행하지 않는다. 이 adapter는 logical workspace
 * reference만 trusted runner에 전달하고, 반환 결과만 local contract로 검증한다.
 */
export class RunnerCodexRuntime implements LlmRuntime {
  public constructor(private readonly runnerClient: RunnerClient) {}

  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    await this.runnerClient.preflight("codex");
    const result = await this.runnerClient.runCodex({
      agent: {
        id: input.agent.id,
        slug: input.agent.slug,
        name: input.agent.name,
        role: input.agent.role,
        model: input.agent.model,
        allowedTools: [...input.agent.allowedTools],
        maxRuntimeSeconds: input.agent.maxRuntimeSeconds
      },
      workspace: workspaceReferenceForAgent(input.agent),
      prompt: input.prompt
    });
    return completeCodexResult(runtimeResultSchema.parse(result), input);
  }
}

export class HttpLlmRuntime implements LlmRuntime {
  private readonly endpoint: ValidatedHttpRuntimeEndpoint;

  public constructor(endpoint: string | ValidatedHttpRuntimeEndpoint, private readonly token?: string) {
    this.endpoint = typeof endpoint === "string" ? validateHttpRuntimeEndpoint(endpoint) : endpoint;
  }

  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    const response = await fetch(this.endpoint.endpoint, httpRuntimeFetchOptions({ method: "POST", headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }, body: JSON.stringify(redactValue(httpRuntimePayload(input))), signal: runtimeAbortSignal(input) }));
    if (!response.ok) throw new Error(`LLM runtime HTTP ${response.status}`);
    return runtimeResultSchema.parse(redactValue(await response.json()));
  }
}

/**
 * macOS host의 OAuth를 Docker Worker로 복사하지 않고, loopback 전용 bridge에만
 * 실행 요청을 넘긴다. 이 경로는 저위험 evidence-only 업무에만 쓰며 일반 HTTP
 * runtime의 public egress allowlist를 우회하는 용도로 사용할 수 없다.
 */
export class HostCodexOauthBridgeRuntime implements LlmRuntime {
  public constructor(private readonly config = loadCodexExecutionBridgeConfig()) {}

  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    const response = await fetch(this.config.endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${this.config.token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(redactValue(httpRuntimePayload(input))),
      redirect: "error",
      signal: runtimeAbortSignal(input)
    });
    if (!response.ok) throw new Error(`로컬 Codex 실행 bridge HTTP ${response.status}`);
    return runtimeResultSchema.parse(redactValue(await response.json()));
  }
}

export interface GameplayQaEvidence {
  schemaVersion: "gameplay-qa-evidence.v1";
  entrypoint: string;
  scenarioSha256: string;
  state: unknown | null;
  consoleErrors: unknown[];
  screenshot: { path: "gameplay-qa-screenshot.png"; sha256: string; bytes: number };
}

const gameplayQaEvidenceSchema = z.object({
  schemaVersion: z.literal("gameplay-qa-evidence.v1"),
  entrypoint: z.string().min(1).max(240),
  scenarioSha256: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.unknown().nullable(),
  consoleErrors: z.array(z.unknown()).max(100),
  screenshot: z.object({ path: z.literal("gameplay-qa-screenshot.png"), sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().positive() }).strict()
}).strict();

/** host bridge가 승인된 logical workspace 안에서만 실제 browser QA evidence를 생성한다. */
export async function collectHostGameplayQaEvidence(agent: RuntimeAgent): Promise<GameplayQaEvidence> {
  const config = loadCodexExecutionBridgeConfig();
  const endpoint = new URL(config.endpoint);
  endpoint.pathname = "/v1/gameplay-evidence";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ workspace: workspaceReferenceForAgent(agent) }),
    redirect: "error",
    signal: AbortSignal.timeout(55_000)
  });
  if (!response.ok) throw new Error(`로컬 게임 QA bridge HTTP ${response.status}`);
  return gameplayQaEvidenceSchema.parse(redactValue(await response.json()));
}

export interface WebUiQaEvidence {
  schemaVersion: "web-ui-qa-evidence.v1";
  entrypoint: string;
  scenarioSha256: string;
  viewports: Array<{ name: "desktop" | "tablet" | "mobile"; width: number; height: number; screenshot: `ui-qa-${"desktop" | "tablet" | "mobile"}.png`; screenshotSha256: string; screenshotBytes: number; horizontalOverflow: boolean; focusableCount: number; consoleErrors: unknown[] }>;
}

const webUiQaEvidenceSchema = z.object({
  schemaVersion: z.literal("web-ui-qa-evidence.v1"),
  entrypoint: z.string().min(1).max(240),
  scenarioSha256: z.string().regex(/^[a-f0-9]{64}$/),
  viewports: z.array(z.object({ name: z.enum(["desktop", "tablet", "mobile"]), width: z.number().int().positive(), height: z.number().int().positive(), screenshot: z.enum(["ui-qa-desktop.png", "ui-qa-tablet.png", "ui-qa-mobile.png"]), screenshotSha256: z.string().regex(/^[a-f0-9]{64}$/), screenshotBytes: z.number().int().positive(), horizontalOverflow: z.boolean(), focusableCount: z.number().int().nonnegative(), consoleErrors: z.array(z.unknown()).max(100) }).strict()).length(3)
}).strict();

/** 시각 QA는 실제 세 viewport·console·overflow 결과가 모두 있을 때만 완료 후보를 만든다. */
export async function collectHostWebUiQaEvidence(agent: RuntimeAgent): Promise<WebUiQaEvidence> {
  const config = loadCodexExecutionBridgeConfig();
  const endpoint = new URL(config.endpoint);
  endpoint.pathname = "/v1/web-ui-evidence";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ workspace: workspaceReferenceForAgent(agent) }),
    redirect: "error",
    signal: AbortSignal.timeout(60_000)
  });
  if (!response.ok) throw new Error(`로컬 웹 UI QA bridge HTTP ${response.status}`);
  return webUiQaEvidenceSchema.parse(redactValue(await response.json()));
}

interface CodexExecutionBridgeConfig {
  endpoint: string;
  healthEndpoint: string;
  token: string;
}

export function codexExecutionBridgeConfigured(environment: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return environment[CODEX_EXECUTION_BRIDGE_URL_ENV] !== undefined || environment[CODEX_EXECUTION_BRIDGE_TOKEN_ENV] !== undefined;
}

export function loadCodexExecutionBridgeConfig(environment: Readonly<Record<string, string | undefined>> = process.env): CodexExecutionBridgeConfig {
  const rawEndpoint = environment[CODEX_EXECUTION_BRIDGE_URL_ENV]?.trim();
  const token = environment[CODEX_EXECUTION_BRIDGE_TOKEN_ENV]?.trim();
  if (!rawEndpoint || !token) throw new Error(`${CODEX_EXECUTION_BRIDGE_URL_ENV}과 ${CODEX_EXECUTION_BRIDGE_TOKEN_ENV}을 함께 설정해야 합니다.`);
  if (Buffer.byteLength(token, "utf8") < CODEX_EXECUTION_BRIDGE_TOKEN_MIN_BYTES) throw new Error(`${CODEX_EXECUTION_BRIDGE_TOKEN_ENV}은 최소 ${CODEX_EXECUTION_BRIDGE_TOKEN_MIN_BYTES} byte의 무작위 값이어야 합니다.`);
  let endpoint: URL;
  try { endpoint = new URL(rawEndpoint); } catch { throw new Error(`${CODEX_EXECUTION_BRIDGE_URL_ENV}이 올바른 URL이 아닙니다.`); }
  const host = endpoint.hostname.toLowerCase().replace(/\.$/u, "");
  if (endpoint.protocol !== "http:" || !["host.docker.internal", "localhost", "127.0.0.1"].includes(host)
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/v1/runtime") {
    throw new Error(`${CODEX_EXECUTION_BRIDGE_URL_ENV}은 query 없는 http://host.docker.internal:<port>/v1/runtime 또는 local loopback endpoint여야 합니다.`);
  }
  if (!endpoint.port || !Number.isSafeInteger(Number(endpoint.port)) || Number(endpoint.port) < 1024 || Number(endpoint.port) > 65_535) {
    throw new Error(`${CODEX_EXECUTION_BRIDGE_URL_ENV}에는 1024~65535 포트가 필요합니다.`);
  }
  const health = new URL(endpoint);
  health.pathname = "/health";
  return { endpoint: endpoint.toString(), healthEndpoint: health.toString(), token };
}

export async function preflightCodexExecutionBridge(environment: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  const config = loadCodexExecutionBridgeConfig(environment);
  let response: Response;
  try {
    response = await fetch(config.healthEndpoint, { headers: { authorization: `Bearer ${config.token}`, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(5_000) });
  } catch (error: unknown) {
    throw new Error(`로컬 Codex 실행 bridge health 요청 실패: ${redactText(error instanceof Error ? error.message : String(error))}`);
  }
  if (!response.ok) throw new Error(`로컬 Codex 실행 bridge health HTTP ${response.status}`);
  const payload = await response.json().catch(() => null) as { ok?: unknown } | null;
  if (!payload || payload.ok !== true) throw new Error("로컬 Codex 실행 bridge health 응답이 올바르지 않습니다.");
}

function httpRuntimePayload(input: RuntimeInvocation): Record<string, unknown> {
  const workspace = workspaceReferenceForAgent(input.agent);
  return {
    prompt: input.prompt,
    agent: {
      id: input.agent.id,
      slug: input.agent.slug,
      name: input.agent.name,
      role: input.agent.role,
      runtimeType: input.agent.runtimeType,
      model: input.agent.model,
      allowedTools: input.agent.allowedTools,
      maxRuntimeSeconds: input.agent.maxRuntimeSeconds,
      workspace
    },
    task: input.task,
    wiki: input.wiki,
    skills: input.skills
  };
}

export class DeterministicRuntime implements LlmRuntime {
  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    const task = input.task as { title?: string } | null;
    return { summary: task?.title ? `${input.agent.role}가 '${task.title}' 업무를 분석했고, 다음 실행에서 구체적인 산출물을 생성해야 합니다.` : `${input.agent.role}에게 우선 업무가 없습니다.`, taskPatch: task ? { status: "in_progress", nextAction: "구체적 산출물과 검증 근거를 작성한다." } : undefined, checkpoint: task ? { artifacts: [], verification: [], blockers: [], nextAction: "구체적 산출물과 검증 근거를 작성한다." } : undefined };
  }
}

export function selectRuntime(agent: RuntimeAgent, runnerClient: RunnerClient = createRunnerClientFromEnvironment()): LlmRuntime {
  if (agent.runtimeType === "openai_responses") return new OpenAIResponsesRuntime();
  if (agent.runtimeType === "codex_cli") return codexExecutionBridgeConfigured() ? new HostCodexOauthBridgeRuntime() : localCodexOauthExperimentalEnabled() ? new LocalCodexOauthReadOnlyRuntime() : new RunnerCodexRuntime(runnerClient);
  if (agent.runtimeType === "http") { if (!process.env.LLM_RUNTIME_URL) throw new Error("LLM_RUNTIME_URL이 필요합니다."); return new HttpLlmRuntime(validateHttpRuntimeEndpoint(process.env.LLM_RUNTIME_URL), process.env.LLM_RUNTIME_TOKEN); }
  return new DeterministicRuntime();
}
export function localCodexOauthExperimentalEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment[LOCAL_CODEX_OAUTH_FLAG] === "1";
}
export function localCodexOauthWorkspaceWriteExperimentalEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
  return localCodexOauthExperimentalEnabled(environment) && environment[LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_FLAG] === "1";
}
export function localCodexOauthReadOnlyPolicyError(allowedTools: readonly string[]): string | undefined {
  if (localCodexOauthWorkspaceWriteExperimentalEnabled()) return undefined;
  const forbidden = allowedTools.filter((tool) => tool !== "filesystem");
  if (forbidden.length > 0) return `로컬 Codex OAuth 실험 모드는 읽기 전용 조사에만 사용하므로 filesystem 외 도구(${forbidden.join(", ")})를 허용하지 않습니다.`;
  return undefined;
}
function sandboxFor(tools: readonly string[]): "read-only" | "workspace-write" {
  const mayWrite = tools.some((tool) => ["filesystem", "git", "test"].includes(tool));
  if (!mayWrite) return "read-only";
  // Runtime 계약은 컨테이너 설정과 무관하게 허용 workspace 밖의 쓰기를 요구하지 않는다.
  return "workspace-write";
}
function runtimeAbortSignal(input: RuntimeInvocation): AbortSignal {
  const timeout = AbortSignal.timeout(input.agent.maxRuntimeSeconds * 1_000);
  return input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
}

async function runCodex(executable: string, args: string[], cwd: string, codexHome: string | undefined, timeoutSeconds: number, signal?: AbortSignal): Promise<string> {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error("Codex CLI timeout은 0보다 큰 유한한 초 단위 값이어야 합니다.");
  }
  if (signal?.aborted) throw new Error("Codex CLI 실행이 Worker 취소 신호로 시작 전에 중단되었습니다.");
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env: codexChildEnvironment(codexHome),
      stdio: ["pipe", "pipe", "pipe"],
      // POSIX에서는 별도 process group을 만들어 timeout이 손자 프로세스를 남기지 않게 한다.
      detached: process.platform !== "win32"
    });
    let stdout = "";
    let stderr = "";
    let terminationReason: "timeout" | "cancelled" | undefined;
    let terminationTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let settled = false;

    const clearTimers = (): void => {
      if (terminationTimer) clearTimeout(terminationTimer);
      if (killTimer) clearTimeout(killTimer);
      if (closeTimer) clearTimeout(closeTimer);
      signal?.removeEventListener("abort", abort);
    };
    const settle = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      callback();
    };
    const timeoutError = (message: string, signal: NodeJS.Signals | null = "SIGKILL"): Error & { stdout: string; stderr: string; killed: boolean; signal: NodeJS.Signals | null } => Object.assign(new Error(message), { stdout, stderr, killed: true, signal });

    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      settle(() => reject(error));
    });
    child.on("close", (code, signal) => {
      if (terminationReason) {
        const message = terminationReason === "timeout"
          ? `Codex CLI 시간 제한(${timeoutSeconds}초)을 초과해 프로세스 그룹 종료 절차를 실행했습니다.`
          : "Codex CLI 실행이 Worker 취소 신호로 프로세스 그룹 종료 절차를 실행했습니다.";
        settle(() => reject(timeoutError(message, signal)));
      } else if (code === 0) {
        settle(() => resolve(stdout));
      } else {
        settle(() => reject(Object.assign(new Error(`exit=${code ?? "null"} signal=${signal ?? "none"}`), { stdout, stderr, killed: signal !== null, signal })));
      }
    });
    const terminate = (reason: "timeout" | "cancelled"): void => {
      if (settled) return;
      terminationReason = reason;
      signalCodexProcessGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        signalCodexProcessGroup(child, "SIGKILL");
        closeTimer = setTimeout(() => {
          if (settled) return;
          const message = reason === "timeout"
            ? `Codex CLI 시간 제한(${timeoutSeconds}초) 뒤 SIGKILL을 보냈지만 ${CODEX_CLOSE_GRACE_MS}ms 안에 close 이벤트가 도착하지 않았습니다.`
            : `Codex CLI 취소 뒤 SIGKILL을 보냈지만 ${CODEX_CLOSE_GRACE_MS}ms 안에 close 이벤트가 도착하지 않았습니다.`;
          settle(() => reject(timeoutError(message)));
          releaseCodexChildStreams(child);
        }, CODEX_CLOSE_GRACE_MS);
      }, CODEX_TERMINATION_GRACE_MS);
    };
    const abort = (): void => terminate("cancelled");
    terminationTimer = setTimeout(() => terminate("timeout"), Math.ceil(timeoutSeconds * 1_000));
    signal?.addEventListener("abort", abort, { once: true });
    child.stdin?.end();
  });
}

function signalCodexProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // child가 이미 종료됐거나 group signal을 허용하지 않는 환경이면 direct child 종료를 시도한다.
    }
  }
  try { child.kill(signal); } catch { /* 이미 종료된 child는 별도 처리할 필요가 없다. */ }
}

function releaseCodexChildStreams(child: ChildProcess): void {
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.unref();
}
function codexChildEnvironment(codexHome: string | undefined): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  if (codexHome) environment.CODEX_HOME = codexHome;
  else delete environment.CODEX_HOME;
  // Codex child는 Worker 제어 평면의 credential과 proxy를 상속할 이유가 없다.
  for (const name of Object.keys(environment)) {
    if (/(?:^|_)(?:token|secret|password|pass|api_key|private_key|database_url|connection_string)(?:$|_)/i.test(name) || /^(?:PG|POSTGRES_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|OPENAI_BASE_URL)/i.test(name)) delete environment[name];
  }
  return environment;
}
function formatProcessError(error: unknown): string { if (!(error instanceof Error)) return redactText(String(error)); const detail = error as Error & { stdout?: string; stderr?: string; killed?: boolean; signal?: string | null }; return redactText([error.message, detail.killed ? "killed=true" : "", detail.signal ? `signal=${detail.signal}` : "", detail.stderr?.trim() ? `stderr=${detail.stderr.trim().slice(-2_000)}` : "", detail.stdout?.trim() ? `stdout=${detail.stdout.trim().slice(-1_000)}` : ""].filter(Boolean).join(" | ")); }
function extractJsonObject(stdout: string): unknown | undefined {
  for (const line of stdout.trim().split("\n").reverse()) {
    try {
      const event = JSON.parse(line) as { type?: string; item?: { type?: string; text?: string } };
      if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text) return JSON.parse(event.item.text);
    } catch { continue; }
  }
  const start = stdout.lastIndexOf("{"); if (start < 0) return undefined; try { return JSON.parse(stdout.slice(start)); } catch { return undefined; }
}
function completeCodexResult(result: RuntimeResult, input: RuntimeInvocation): RuntimeResult { const task = input.task as { title?: string } | null; return { ...result, taskPatch: result.taskPatch ?? (task ? { status: "in_progress", nextAction: "산출물과 검증 근거를 다음 checkpoint에 보강한다." } : undefined), checkpoint: result.checkpoint ?? (task ? { artifacts: [], verification: [], blockers: [], nextAction: "산출물과 검증 근거를 다음 checkpoint에 보강한다." } : undefined) }; }
export function runtimeResultJsonSchema(): object {
  const text = { type: "string" };
  const textList = { type: "array", items: text };
  return {
    type: "object", additionalProperties: false, required: ["summary", "taskPatch", "checkpoint", "memoryCandidates", "collaborationRequests", "issueProposals", "learningCandidates"], properties: {
      summary: text,
      taskPatch: { type: "object", additionalProperties: false, required: ["status", "nextAction"], properties: { status: { type: "string", enum: ["todo", "in_progress", "blocked", "in_review", "done", "needs_approval", "failed"] }, nextAction: text } },
      checkpoint: { type: "object", additionalProperties: false, required: ["artifacts", "verification", "blockers", "nextAction"], properties: { artifacts: textList, verification: textList, blockers: textList, nextAction: text } },
      memoryCandidates: { type: "array", items: { type: "object", additionalProperties: false, required: ["title", "claim", "evidence", "reuseWhen", "confidence", "visibility"], properties: { title: text, claim: text, evidence: text, reuseWhen: text, confidence: { type: "number" }, visibility: { type: "string", enum: ["personal", "shared"] } } } },
      collaborationRequests: { type: "array", items: { type: "object", additionalProperties: false, required: ["toAgentSlug", "kind", "message"], properties: { toAgentSlug: text, kind: { type: "string", enum: ["review", "reuse", "consultation"] }, message: text } } },
      issueProposals: { type: "array", items: { type: "object", additionalProperties: false, required: ["localId", "title", "description", "assigneeSlug", "priority", "acceptanceCriteria", "dependsOn"], properties: { localId: text, title: text, description: text, assigneeSlug: text, priority: { type: "integer", minimum: 1, maximum: 5 }, acceptanceCriteria: textList, dependsOn: textList } } },
      learningCandidates: {
        type: "array",
        items: {
          // Codex Structured Outputs는 oneOf를 수용하지 않는다. targetKind가 서로 배타적인
          // 후보를 anyOf로 표현하고, 실행 뒤 Zod strict union으로 다시 검증한다.
          anyOf: [
            { type: "object", additionalProperties: false, required: ["targetKind", "scope", "title", "rationale", "expectedOutcome", "payload"], properties: { targetKind: { type: "string", const: "memory" }, scope: { type: "string", enum: ["issue", "project", "company"] }, title: text, rationale: text, expectedOutcome: text, payload: { type: "object", additionalProperties: false, required: ["claim", "evidence", "reuseWhen", "confidence", "visibility"], properties: { claim: text, evidence: text, reuseWhen: text, confidence: { type: "number" }, visibility: { type: "string", enum: ["personal", "shared"] } } } } },
            { type: "object", additionalProperties: false, required: ["targetKind", "scope", "title", "rationale", "expectedOutcome", "payload"], properties: { targetKind: { type: "string", const: "prompt_profile" }, scope: { type: "string", enum: ["project", "company"] }, title: text, rationale: text, expectedOutcome: text, payload: { type: "object", additionalProperties: false, required: ["targetAgentSlug", "roleTemplateName", "roleTemplateMarkdown", "agentOverlayMarkdown"], properties: { targetAgentSlug: text, roleTemplateName: text, roleTemplateMarkdown: text, agentOverlayMarkdown: text } } } },
            { type: "object", additionalProperties: false, required: ["targetKind", "scope", "title", "rationale", "expectedOutcome", "payload"], properties: { targetKind: { type: "string", const: "skill" }, scope: { type: "string", enum: ["project", "company"] }, title: text, rationale: text, expectedOutcome: text, payload: { type: "object", additionalProperties: false, required: ["slug", "description", "contentMarkdown", "scopeRef", "targetAgentSlugs"], properties: { slug: text, description: text, contentMarkdown: text, scopeRef: { type: ["string", "null"] }, targetAgentSlugs: textList } } } },
            { type: "object", additionalProperties: false, required: ["targetKind", "scope", "title", "rationale", "expectedOutcome", "payload"], properties: { targetKind: { type: "string", const: "subagent_spec" }, scope: { type: "string", enum: ["project", "company"] }, title: text, rationale: text, expectedOutcome: text, payload: { type: "object", additionalProperties: false, required: ["targetAgentSlug", "slug", "instructionsMarkdown", "invocationWhen"], properties: { targetAgentSlug: text, slug: text, instructionsMarkdown: text, invocationWhen: text } } } }
          ]
        }
      }
    }
  };
}
