import { createHash, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import express from "express";
import { z } from "zod";
import { runtimeResultJsonSchema, runtimeResultSchema } from "./worker/runtime.js";
import { resolveWorkspaceReference } from "./worker/workspace-policy.js";

const inputSchema = z.object({ instruction: z.string().trim().min(10).max(5_000), agents: z.array(z.object({ id: z.string().uuid(), name: z.string().trim().min(1).max(180), role: z.string().trim().min(1).max(180) }).strict()).min(1).max(100) }).strict();
const runtimeInputSchema = z.object({
  prompt: z.string().min(1).max(100_000),
  agent: z.object({
    id: z.string().uuid(), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,80}$/), name: z.string().min(1).max(180), role: z.string().min(1).max(180),
    runtimeType: z.literal("codex_cli"), model: z.string().max(120).nullable(), allowedTools: z.array(z.literal("filesystem")).max(1),
    maxRuntimeSeconds: z.number().int().min(30).max(7_200), workspace: z.object({ rootKey: z.string(), relativePath: z.string() }).strict()
  }).strict(),
  task: z.unknown(), wiki: z.array(z.unknown()).max(300), skills: z.array(z.unknown()).max(300)
}).strict();
const token = process.env.R2STUDIO_PLANNER_BRIDGE_TOKEN?.trim();
const port = Number.parseInt(process.env.R2STUDIO_PLANNER_BRIDGE_PORT ?? "3004", 10);
const model = process.env.R2STUDIO_PLANNER_CODEX_MODEL?.trim() || "gpt-5.3-codex-spark";
const codexBinary = process.env.R2STUDIO_CODEX_BIN?.trim() || "codex";
const runtimeSandbox = resolveRuntimeSandbox();

if (!token || token.length < 32) throw new Error("R2STUDIO_PLANNER_BRIDGE_TOKEN은 32자 이상이어야 합니다.");
if (!Number.isSafeInteger(port) || port < 1024 || port > 65_535) throw new Error("R2STUDIO_PLANNER_BRIDGE_PORT가 올바르지 않습니다.");

const app = express();
app.use(express.json({ limit: "512kb" }));
app.get("/health", (request, response) => {
  if (!authorized(request)) return response.status(401).json({ error: "인증되지 않은 Codex bridge 요청입니다." });
  response.json({ ok: true, model });
});
app.post("/v1/plan", async (request, response) => {
  if (!authorized(request)) return response.status(401).json({ error: "인증되지 않은 Planner 브리지 요청입니다." });
  const parsed = inputSchema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: "Planner 브리지 입력 형식이 올바르지 않습니다." });
  try {
    response.json({ content: await runCodexPlanner(parsed.data) });
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : "Codex Planner 실패");
    response.status(502).json({ error: "Codex Planner가 계획을 만들지 못했습니다." });
  }
});
app.post("/v1/runtime", async (request, response) => {
  if (!authorized(request)) return response.status(401).json({ error: "인증되지 않은 Codex 실행 bridge 요청입니다." });
  const parsed = runtimeInputSchema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: "Codex 실행 bridge 입력 형식이 올바르지 않습니다." });
  try {
    response.json(await runCodexRuntime(parsed.data));
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : "Codex runtime 실패");
    response.status(502).json({ error: "Codex 실행 bridge가 업무를 수행하지 못했습니다." });
  }
});
app.listen(port, "127.0.0.1", () => console.log(`R2Studio Codex bridge listening on 127.0.0.1:${port}`));

async function runCodexPlanner(input: z.output<typeof inputSchema>): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "r2studio-planner-"));
  const outputPath = join(directory, "result.json");
  const prompt = [
    "당신은 R2Studio의 회사 운영 계획자다. 다음 JSON의 instruction을 Goal 하나와 첫 조사·계획 Issue 하나로 구체화하라.",
    "응답은 JSON 객체만 반환한다: { goal: { title, description, acceptanceCriteria }, issue: { title, description, acceptanceCriteria, assigneeAgentId, nextAction } }.",
    "외부 발송, 결제, 배포, 삭제, 권한 변경을 지시하지 마라. assigneeAgentId는 agents 안의 ID 하나를 그대로 사용한다.",
    JSON.stringify(input)
  ].join("\n\n");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(codexBinary, ["exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--sandbox", "read-only", "--model", model, "--output-last-message", outputPath, prompt], { stdio: ["ignore", "ignore", "pipe"], detached: true });
      let stderr = "";
      const timer = setTimeout(() => { if (child.pid) process.kill(-child.pid, "SIGTERM"); }, 40_000);
      child.stderr.on("data", (chunk: Buffer) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_000); });
      child.once("error", reject);
      child.once("close", (code) => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(`codex exec 종료 코드 ${code}: ${stderr}`)); });
    });
    return await readFile(outputPath, "utf8");
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function runCodexRuntime(input: z.output<typeof runtimeInputSchema>): Promise<z.output<typeof runtimeResultSchema>> {
  const workspace = await resolveWorkspaceReference(input.agent.workspace);
  const directory = await mkdtemp(join(tmpdir(), "r2studio-runtime-"));
  const schemaPath = join(directory, "runtime.schema.json");
  const outputPath = join(directory, "result.json");
  const prompt = [
    "당신은 R2Studio의 실행 직원이다. 주어진 업무 계약·역할 프롬프트·지식만 따른다.",
    "외부 발송, 결제, 배포, 삭제, 권한 변경은 절대 수행하지 않는다. workspace 밖 파일에는 접근하지 않는다.",
    "작업은 현재 workspace 내부에서만 수행한다. 최종 응답은 지정 JSON schema 하나만 반환한다.",
    input.prompt
  ].join("\n\n");
  try {
    await writeFile(schemaPath, JSON.stringify(runtimeResultJsonSchema()), "utf8");
    await runCodex([
      "exec", "--ephemeral", "--ignore-user-config", "--json", "--cd", workspace.path,
      "--sandbox", runtimeSandbox, "--output-schema", schemaPath, "--output-last-message", outputPath,
      "--skip-git-repo-check", "--model", input.agent.model || model, prompt
    ], input.agent.maxRuntimeSeconds);
    return runtimeResultSchema.parse(JSON.parse(await readFile(outputPath, "utf8")));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function resolveRuntimeSandbox(): "workspace-write" | "danger-full-access" {
  const requested = process.env.R2STUDIO_CODEX_EXECUTION_BRIDGE_SANDBOX?.trim() || "workspace-write";
  if (requested === "workspace-write") return requested;
  if (requested === "danger-full-access" && process.env.R2STUDIO_CODEX_EXECUTION_BRIDGE_ALLOW_DANGER_FULL_ACCESS === "1") return requested;
  throw new Error("Codex 실행 bridge sandbox는 workspace-write 기본값만 허용합니다. danger-full-access는 명시적인 local opt-in flag가 필요합니다.");
}

async function runCodex(args: readonly string[], timeoutSeconds: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(codexBinary, args, { stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32", env: codexEnvironment() });
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM");
    }, timeoutSeconds * 1_000);
    child.stderr.on("data", (chunk: Buffer) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_000); });
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!timedOut && code === 0) resolve();
      else reject(new Error(timedOut ? `Codex 실행 시간이 ${timeoutSeconds}초를 초과했습니다.` : `codex exec 종료 코드 ${code}: ${stderr}`));
    });
  });
}

function authorized(request: express.Request): boolean {
  const authorization = request.get("authorization");
  return authorization?.startsWith("Bearer ") === true && sameSecret(authorization.slice(7), token!);
}

function codexEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(environment)) {
    if (/(?:^|_)(?:token|secret|password|pass|api_key|private_key|database_url|connection_string)(?:$|_)/i.test(name) || /^(?:PG|POSTGRES_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|OPENAI_BASE_URL)/i.test(name)) delete environment[name];
  }
  return environment;
}

function sameSecret(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}
