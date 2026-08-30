import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import OpenAI from "openai";
import { z } from "zod";

export const runtimeResultSchema = z.object({
  summary: z.string().min(1).max(10_000),
  taskPatch: z.object({ status: z.enum(["todo", "in_progress", "blocked", "in_review", "done", "needs_approval", "failed"]).optional(), nextAction: z.string().min(3).max(1_000).optional() }).optional(),
  checkpoint: z.object({ artifacts: z.array(z.string().min(1).max(500)).max(30).default([]), verification: z.array(z.string().min(1).max(1_000)).max(30).default([]), blockers: z.array(z.string().min(1).max(1_000)).max(20).default([]), nextAction: z.string().min(3).max(1_000) }).optional(),
  memoryCandidates: z.array(z.object({ title: z.string().min(3).max(180), claim: z.string().min(10).max(5_000), evidence: z.string().min(5).max(5_000), reuseWhen: z.string().min(5).max(2_000), confidence: z.number().min(0).max(1) })).max(8).optional()
});
export type RuntimeResult = z.infer<typeof runtimeResultSchema>;
export interface RuntimeAgent { id: string; slug: string; name: string; role: string; runtimeType: "deterministic" | "openai_responses" | "codex_cli" | "http"; model: string | null; workspacePath: string | null; codexHomePath: string | null; maxRuntimeSeconds: number; maxMonthlyCents: number; monthlySpendCents: number; estimatedRunCents: number; allowedTools: string[]; }
export interface RuntimeInvocation { prompt: string; agent: RuntimeAgent; task: unknown; wiki: unknown[]; skills: unknown[]; }
export interface LlmRuntime { run(input: RuntimeInvocation): Promise<RuntimeResult>; }

export function resolveWorkspacePath(agent: Pick<RuntimeAgent, "slug" | "workspacePath">): string {
  return resolve(agent.workspacePath ?? join(process.cwd(), "runtime", "agents", agent.slug, "workspace"));
}

export class OpenAIResponsesRuntime implements LlmRuntime {
  private readonly client: Pick<OpenAI, "responses">;
  public constructor(apiKey = process.env.OPENAI_API_KEY, client?: Pick<OpenAI, "responses">) { if (!apiKey && !client) throw new Error("OPENAI_API_KEY가 필요합니다."); this.client = client ?? new OpenAI({ apiKey: apiKey! }); }
  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    if (!input.agent.model) throw new Error(`${input.agent.slug}에 OpenAI model 설정이 필요합니다.`);
    const response = await this.client.responses.create({ model: input.agent.model, instructions: "반드시 지정된 JSON 객체만 반환한다. Markdown fence나 부가 설명을 쓰지 않는다.", input: input.prompt, max_output_tokens: 8_000 }, { signal: AbortSignal.timeout(input.agent.maxRuntimeSeconds * 1_000) });
    return runtimeResultSchema.parse(JSON.parse(response.output_text));
  }
}

export class CodexCliRuntime implements LlmRuntime {
  public constructor(private readonly executable = process.env.CODEX_EXECUTABLE ?? "codex") {}
  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    const workspace = resolveWorkspacePath(input.agent);
    const codexHome = resolve(input.agent.codexHomePath ?? join(process.cwd(), "runtime", "agents", input.agent.slug, "codex-home"));
    await mkdir(workspace, { recursive: true }); await mkdir(codexHome, { recursive: true });
    const runDirectory = await mkdtemp(join(tmpdir(), `r2studio-${input.agent.slug}-`));
    const schemaPath = join(runDirectory, "heartbeat.schema.json"); const outputPath = join(runDirectory, "result.json");
    await writeFile(schemaPath, JSON.stringify(toJsonSchema()), "utf8");
    const args = ["exec", "--ignore-user-config", "--json", "--cd", workspace, "--sandbox", sandboxFor(input.agent.allowedTools), "--output-schema", schemaPath, "--output-last-message", outputPath, "--skip-git-repo-check"];
    // 네트워크는 명시적으로 web 권한을 받은 조사 업무에만 열어, 파일 작업 권한이 곧 외부 접근 권한이 되지 않게 한다.
    if (input.agent.allowedTools.includes("web")) args.push("-c", "sandbox_workspace_write.network_access=true");
    if (input.agent.model) args.push("--model", input.agent.model);
    args.push(input.prompt);
    let stdout = "";
    try { stdout = await runCodex(this.executable, args, workspace, codexHome, input.agent.maxRuntimeSeconds); }
    catch (error: unknown) { throw new Error(`Codex CLI 실행 실패: ${formatProcessError(error)}`); }
    try { return completeCodexResult(runtimeResultSchema.parse(JSON.parse(await readFile(outputPath, "utf8"))), input); }
    catch (error: unknown) {
      const candidate = extractJsonObject(stdout);
      if (candidate) return completeCodexResult(runtimeResultSchema.parse(candidate), input);
      throw new Error(`Codex CLI가 구조화된 결과를 남기지 않았습니다: ${error instanceof Error ? error.message : String(error)} | stdout=${stdout.trim().slice(-2_000) || "(비어 있음)"}`);
    }
  }
}

export class HttpLlmRuntime implements LlmRuntime {
  public constructor(private readonly endpoint: string, private readonly token?: string) {}
  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    const response = await fetch(this.endpoint, { method: "POST", headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }, body: JSON.stringify(input), signal: AbortSignal.timeout(input.agent.maxRuntimeSeconds * 1_000) });
    if (!response.ok) throw new Error(`LLM runtime HTTP ${response.status}`);
    return runtimeResultSchema.parse(await response.json());
  }
}

export class DeterministicRuntime implements LlmRuntime {
  public async run(input: RuntimeInvocation): Promise<RuntimeResult> {
    const task = input.task as { title?: string } | null;
    return { summary: task?.title ? `${input.agent.role}가 '${task.title}' 업무를 분석했고, 다음 실행에서 구체적인 산출물을 생성해야 합니다.` : `${input.agent.role}에게 우선 업무가 없습니다.`, taskPatch: task ? { status: "in_progress", nextAction: "구체적 산출물과 검증 근거를 작성한다." } : undefined, checkpoint: task ? { artifacts: [], verification: [], blockers: [], nextAction: "구체적 산출물과 검증 근거를 작성한다." } : undefined };
  }
}

export function selectRuntime(agent: RuntimeAgent): LlmRuntime {
  if (agent.runtimeType === "openai_responses") return new OpenAIResponsesRuntime();
  if (agent.runtimeType === "codex_cli") return new CodexCliRuntime();
  if (agent.runtimeType === "http") { if (!process.env.LLM_RUNTIME_URL) throw new Error("LLM_RUNTIME_URL이 필요합니다."); return new HttpLlmRuntime(process.env.LLM_RUNTIME_URL, process.env.LLM_RUNTIME_TOKEN); }
  return new DeterministicRuntime();
}
function sandboxFor(tools: readonly string[]): "read-only" | "workspace-write" | "danger-full-access" {
  const mayWrite = tools.some((tool) => ["filesystem", "git", "test"].includes(tool));
  if (!mayWrite) return "read-only";
  // Docker의 컨테이너 경계를 별도 sandbox로 사용하면 bwrap namespace 권한 없이도 직원 workspace에 산출물을 남길 수 있다.
  return process.env.CODEX_USE_CONTAINER_SANDBOX === "true" ? "danger-full-access" : "workspace-write";
}
async function runCodex(executable: string, args: string[], cwd: string, codexHome: string, timeoutSeconds: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env: codexChildEnvironment(codexHome), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutSeconds * 1_000);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(Object.assign(new Error(`exit=${code ?? "null"} signal=${signal ?? "none"}`), { stdout, stderr, killed: signal !== null, signal }));
    });
    child.stdin.end();
  });
}
function codexChildEnvironment(codexHome: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: codexHome };
  // Codex child는 Worker DB에 연결할 이유가 없으므로, 관례적인 PostgreSQL 연결 변수를 넘기지 않는다.
  for (const name of ["DATABASE_URL", "PGHOST", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD", "PGSSLMODE", "POSTGRES_HOST", "POSTGRES_PORT", "POSTGRES_DB", "POSTGRES_USER", "POSTGRES_PASSWORD", "LLM_RUNTIME_URL", "LLM_RUNTIME_TOKEN"]) delete environment[name];
  return environment;
}
function formatProcessError(error: unknown): string { if (!(error instanceof Error)) return String(error); const detail = error as Error & { stdout?: string; stderr?: string; killed?: boolean; signal?: string | null }; return [error.message, detail.killed ? "killed=true" : "", detail.signal ? `signal=${detail.signal}` : "", detail.stderr?.trim() ? `stderr=${detail.stderr.trim().slice(-2_000)}` : "", detail.stdout?.trim() ? `stdout=${detail.stdout.trim().slice(-1_000)}` : ""].filter(Boolean).join(" | "); }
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
function toJsonSchema(): object {
  const text = { type: "string" };
  const textList = { type: "array", items: text };
  return {
    type: "object", additionalProperties: false, required: ["summary", "taskPatch", "checkpoint", "memoryCandidates"], properties: {
      summary: text,
      taskPatch: { type: "object", additionalProperties: false, required: ["status", "nextAction"], properties: { status: { type: "string", enum: ["todo", "in_progress", "blocked", "in_review", "done", "needs_approval", "failed"] }, nextAction: text } },
      checkpoint: { type: "object", additionalProperties: false, required: ["artifacts", "verification", "blockers", "nextAction"], properties: { artifacts: textList, verification: textList, blockers: textList, nextAction: text } },
      memoryCandidates: { type: "array", items: { type: "object", additionalProperties: false, required: ["title", "claim", "evidence", "reuseWhen", "confidence"], properties: { title: text, claim: text, evidence: text, reuseWhen: text, confidence: { type: "number" } } } }
    }
  };
}
