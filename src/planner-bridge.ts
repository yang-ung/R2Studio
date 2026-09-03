import { createHash, timingSafeEqual } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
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
const candidateWriterInputSchema = z.object({
  workspaceSubpath: z.string().regex(/^\.publishing\/[0-9a-f-]{36}\/workspace$/u),
  instruction: z.string().trim().min(20).max(24_000),
  maxRuntimeSeconds: z.number().int().min(1).max(7_200)
}).strict();
const gameplayScenarioStepSchema = z.object({
  buttons: z.array(z.enum(["left_mouse_button", "right_mouse_button", "up", "down", "left", "right", "enter", "space", "a", "b"])).min(1).max(4),
  frames: z.number().int().min(1).max(360).default(1),
  mouse_x: z.number().finite().min(0).max(4_096).optional(),
  mouse_y: z.number().finite().min(0).max(4_096).optional()
}).strict();
const gameplayScenarioSchema = z.object({
  version: z.literal("gameplay-qa-scenario.v1"),
  entrypoint: z.string().min(1).max(240).refine(isSafeRelativePath, "entrypoint는 안전한 workspace 상대 경로여야 합니다."),
  steps: z.array(gameplayScenarioStepSchema).min(1).max(80),
  pauseMs: z.number().int().min(0).max(5_000).default(250)
}).strict();
const gameplayEvidenceInputSchema = z.object({
  workspace: z.object({ rootKey: z.string().min(1).max(120), relativePath: z.string().min(1).max(500) }).strict()
}).strict();
const gameplayEvidenceSchema = z.object({
  schemaVersion: z.literal("gameplay-qa-evidence.v1"),
  entrypoint: z.string(),
  scenarioSha256: z.string().regex(/^[a-f0-9]{64}$/),
  state: z.unknown().nullable(),
  consoleErrors: z.array(z.unknown()),
  screenshot: z.object({ path: z.literal("gameplay-qa-screenshot.png"), sha256: z.string().regex(/^[a-f0-9]{64}$/), bytes: z.number().int().positive() }).strict()
}).strict();
const webUiEntrypointSchema = z.string().min(1).max(240).refine(isSafeRelativePath, "entrypoint는 안전한 workspace 상대 경로여야 합니다.");
const webUiScenarioSchema = z.union([
  z.object({
    version: z.literal("web-ui-qa-scenario.v1"),
    entrypoint: webUiEntrypointSchema,
    waitMs: z.number().int().min(0).max(5_000).default(500)
  }).passthrough().transform((scenario) => ({ entrypoint: scenario.entrypoint, waitMs: scenario.waitMs })),
  // 이전 대표 생산 루프가 만든 v1.0 시나리오는 runs 배열에 대기 시간을 보관했다.
  // entrypoint와 최대 대기 시간만 bridge의 실제 관찰 입력으로 승격해 기존 QA를 재실행 가능하게 한다.
  z.object({
    schemaVersion: z.literal("1.0"),
    entrypoint: z.object({ kind: z.literal("workspace-file"), path: webUiEntrypointSchema }).strict(),
    runs: z.array(z.object({ waitMs: z.number().int().min(0).max(5_000) }).passthrough()).min(1).max(12)
  }).passthrough().transform((scenario) => ({
    entrypoint: scenario.entrypoint.path,
    waitMs: Math.max(...scenario.runs.map((run) => run.waitMs))
  }))
]);
const webUiEvidenceInputSchema = z.object({
  workspace: z.object({ rootKey: z.string().min(1).max(120), relativePath: z.string().min(1).max(500) }).strict()
}).strict();
const webUiEvidenceSchema = z.object({
  schemaVersion: z.literal("web-ui-qa-evidence.v1"),
  entrypoint: z.string(),
  scenarioSha256: z.string().regex(/^[a-f0-9]{64}$/),
  viewports: z.array(z.object({ name: z.enum(["desktop", "tablet", "mobile"]), width: z.number().int().positive(), height: z.number().int().positive(), screenshot: z.string(), screenshotSha256: z.string().regex(/^[a-f0-9]{64}$/), screenshotBytes: z.number().int().positive(), horizontalOverflow: z.boolean(), focusableCount: z.number().int().nonnegative(), consoleErrors: z.array(z.unknown()) }).strict()).length(3)
}).strict();
const token = process.env.R2STUDIO_PLANNER_BRIDGE_TOKEN?.trim();
const port = Number.parseInt(process.env.R2STUDIO_PLANNER_BRIDGE_PORT ?? "3004", 10);
// Docker Desktop의 host.docker.internal은 host loopback에 도달하지 못하므로, bridge token을
// 검증하는 단일 service는 host gateway에서도 수신해야 한다.
const bindHost = process.env.R2STUDIO_PLANNER_BRIDGE_BIND_HOST?.trim() || "0.0.0.0";
const model = process.env.R2STUDIO_PLANNER_CODEX_MODEL?.trim() || "gpt-5.3-codex-spark";
const codexBinary = process.env.R2STUDIO_CODEX_BIN?.trim() || "codex";
const runtimeSandbox = resolveRuntimeSandbox();

if (!token || token.length < 32) throw new Error("R2STUDIO_PLANNER_BRIDGE_TOKEN은 32자 이상이어야 합니다.");
if (!Number.isSafeInteger(port) || port < 1024 || port > 65_535) throw new Error("R2STUDIO_PLANNER_BRIDGE_PORT가 올바르지 않습니다.");
if (bindHost !== "0.0.0.0" && bindHost !== "127.0.0.1") throw new Error("R2STUDIO_PLANNER_BRIDGE_BIND_HOST는 0.0.0.0 또는 127.0.0.1이어야 합니다.");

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
app.post("/v1/candidate-writer", async (request, response) => {
  if (!authorized(request)) return response.status(401).json({ error: "인증되지 않은 Codex candidate writer 요청입니다." });
  const parsed = candidateWriterInputSchema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: "Codex candidate writer 입력 형식이 올바르지 않습니다." });
  try {
    await runCodexCandidateWriter(parsed.data);
    response.json({ ok: true });
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : "Codex candidate writer 실패");
    response.status(502).json({ error: "Codex candidate writer가 후보 변경을 만들지 못했습니다." });
  }
});
app.post("/v1/gameplay-evidence", async (request, response) => {
  if (!authorized(request)) return response.status(401).json({ error: "인증되지 않은 게임 QA bridge 요청입니다." });
  const parsed = gameplayEvidenceInputSchema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: "게임 QA bridge 입력 형식이 올바르지 않습니다." });
  try {
    response.json(await runGameplayEvidence(parsed.data));
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : "게임 QA evidence 실패");
    response.status(502).json({ error: "게임 QA bridge가 실제 브라우저 evidence를 만들지 못했습니다." });
  }
});
app.post("/v1/web-ui-evidence", async (request, response) => {
  if (!authorized(request)) return response.status(401).json({ error: "인증되지 않은 웹 UI QA bridge 요청입니다." });
  const parsed = webUiEvidenceInputSchema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: "웹 UI QA bridge 입력 형식이 올바르지 않습니다." });
  try {
    response.json(await runWebUiEvidence(parsed.data));
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : "웹 UI QA evidence 실패");
    response.status(502).json({ error: "웹 UI QA bridge가 실제 브라우저 evidence를 만들지 못했습니다." });
  }
});
app.listen(port, bindHost, () => console.log(`R2Studio Codex bridge listening on ${bindHost}:${port}`));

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

/** candidate volume은 host path로 노출하지 않고, 고정 Docker helper가 exact publishing subpath만 왕복 복사한다. */
async function runCodexCandidateWriter(input: z.output<typeof candidateWriterInputSchema>): Promise<void> {
  const volume = process.env.R2STUDIO_CODEX_CANDIDATE_VOLUME_NAME?.trim() || "r2studio_runner_candidate_workspace";
  const image = process.env.R2STUDIO_CODEX_CANDIDATE_TRANSFER_IMAGE?.trim() || "r2studio-runner-job:latest";
  const modelForWriter = process.env.R2STUDIO_CODEX_CANDIDATE_WRITER_MODEL?.trim() || model;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(volume)) throw new Error("R2STUDIO_CODEX_CANDIDATE_VOLUME_NAME 형식이 올바르지 않습니다.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/@:-]*$/u.test(image)) throw new Error("R2STUDIO_CODEX_CANDIDATE_TRANSFER_IMAGE 형식이 올바르지 않습니다.");
  const directory = await mkdtemp(join(tmpdir(), "r2studio-candidate-oauth-"));
  try {
    await transferCandidateWorkspace("copy_from_volume", volume, image, input.workspaceSubpath, directory, input.maxRuntimeSeconds);
    const workspace = join(directory, "workspace");
    const outputPath = join(directory, "result.txt");
    const prompt = [
      "당신은 R2Studio의 격리 candidate workspace 구현자다.",
      "현재 workspace 안에서만 최소 변경을 수행하라. Git push, 배포, 외부 발송, credential 접근은 금지한다.",
      input.instruction
    ].join("\n\n");
    await runCodex(["exec", "--ephemeral", "--ignore-user-config", "--cd", workspace, "--sandbox", "workspace-write", "--skip-git-repo-check", "--model", modelForWriter, "--output-last-message", outputPath, prompt], input.maxRuntimeSeconds);
    await transferCandidateWorkspace("copy_to_volume", volume, image, input.workspaceSubpath, directory, input.maxRuntimeSeconds);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function transferCandidateWorkspace(direction: "copy_from_volume" | "copy_to_volume", volume: string, image: string, subpath: string, directory: string, maxRuntimeSeconds: number): Promise<void> {
  const script = direction === "copy_from_volume"
    ? "mkdir -p /transfer && cp -a \"/candidate/$1\" /transfer/workspace"
    : "rm -rf \"/candidate/$1\" && mkdir -p \"/candidate/$1\" && cp -a /transfer/workspace/. \"/candidate/$1\"";
  await runProcess("docker", [
    "run", "--rm", "--user", "0:0", "--network", "none",
    "--mount", `type=volume,src=${volume},dst=/candidate`,
    "--mount", `type=bind,src=${directory},dst=/transfer`,
    image, "sh", "-ceu", script, "transfer", subpath
  ], directory, codexEnvironment(), Math.min((maxRuntimeSeconds + 10) * 1_000, 7_210_000));
}

/** 게임별 scenario를 고정해 실제 입력·렌더·상태 변화를 QA 근거로 남긴다. */
async function runGameplayEvidence(input: z.output<typeof gameplayEvidenceInputSchema>): Promise<z.output<typeof gameplayEvidenceSchema>> {
  const workspace = await resolveWorkspaceReference(input.workspace);
  const scenarioPath = join(workspace.path, "gameplay-qa-scenario.json");
  const scenarioText = await readFile(scenarioPath, "utf8");
  const scenario = gameplayScenarioSchema.parse(JSON.parse(scenarioText));
  const entrypointPath = safeWorkspaceFile(workspace.path, scenario.entrypoint);
  await stat(entrypointPath);
  const clientPath = process.env.R2STUDIO_GAMEPLAY_QA_CLIENT_PATH?.trim();
  const nodePath = process.env.R2STUDIO_GAMEPLAY_QA_NODE_PATH?.trim();
  if (!clientPath || !isAbsolute(clientPath)) throw new Error("R2STUDIO_GAMEPLAY_QA_CLIENT_PATH에 절대 경로 Playwright client를 설정해야 합니다.");
  if (!nodePath || !isAbsolute(nodePath)) throw new Error("R2STUDIO_GAMEPLAY_QA_NODE_PATH에 Playwright를 포함한 절대 NODE_PATH를 설정해야 합니다.");
  const directory = await mkdtemp(join(tmpdir(), "r2studio-gameplay-qa-"));
  try {
    await runProcess(process.execPath, [clientPath, "--url", new URL(`file://${entrypointPath}`).toString(), "--actions-json", JSON.stringify({ steps: scenario.steps }), "--iterations", "1", "--pause-ms", String(scenario.pauseMs), "--screenshot-dir", directory], workspace.path, { ...codexEnvironment(), NODE_PATH: nodePath }, 45_000);
    const screenshotSource = join(directory, "shot-0.png");
    const screenshotTarget = safeWorkspaceFile(workspace.path, "gameplay-qa-screenshot.png");
    const stateText = await readOptionalFile(join(directory, "state-0.json"));
    const errorsText = await readOptionalFile(join(directory, "errors-0.json"));
    const screenshotInfo = await stat(screenshotSource);
    if (!screenshotInfo.isFile() || screenshotInfo.size < 1) throw new Error("게임 QA screenshot이 비어 있습니다.");
    await copyFile(screenshotSource, screenshotTarget);
    const evidence = gameplayEvidenceSchema.parse({
      schemaVersion: "gameplay-qa-evidence.v1",
      entrypoint: scenario.entrypoint,
      scenarioSha256: sha256(scenarioText),
      state: parseJsonOrNull(stateText),
      consoleErrors: parseJsonArray(errorsText),
      screenshot: { path: "gameplay-qa-screenshot.png", sha256: sha256(await readFile(screenshotSource)), bytes: screenshotInfo.size }
    });
    await writeFile(safeWorkspaceFile(workspace.path, "gameplay-qa-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    return evidence;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** 동일한 viewport 매트릭스로만 캡처해, 보고서의 미관 선언이 QA 근거를 대체하지 못하게 한다. */
async function runWebUiEvidence(input: z.output<typeof webUiEvidenceInputSchema>): Promise<z.output<typeof webUiEvidenceSchema>> {
  const workspace = await resolveWorkspaceReference(input.workspace);
  const scenarioPath = join(workspace.path, "web-ui-qa-scenario.json");
  const scenarioText = await readFile(scenarioPath, "utf8");
  const scenario = webUiScenarioSchema.parse(JSON.parse(scenarioText));
  const entrypointPath = safeWorkspaceFile(workspace.path, scenario.entrypoint);
  await stat(entrypointPath);
  const clientPath = process.env.R2STUDIO_WEB_UI_QA_CLIENT_PATH?.trim();
  const nodePath = process.env.R2STUDIO_WEB_UI_QA_NODE_PATH?.trim();
  if (!clientPath || !isAbsolute(clientPath)) throw new Error("R2STUDIO_WEB_UI_QA_CLIENT_PATH에 절대 경로 Playwright client를 설정해야 합니다.");
  if (!nodePath || !isAbsolute(nodePath)) throw new Error("R2STUDIO_WEB_UI_QA_NODE_PATH에 Playwright를 포함한 절대 NODE_PATH를 설정해야 합니다.");
  const directory = await mkdtemp(join(tmpdir(), "r2studio-web-ui-qa-"));
  try {
    await runProcess(process.execPath, [clientPath, "--url", new URL(`file://${entrypointPath}`).toString(), "--wait-ms", String(scenario.waitMs), "--output-dir", directory], workspace.path, { ...codexEnvironment(), NODE_PATH: nodePath }, 55_000);
    const browserResult = z.object({ schemaVersion: z.literal("web-ui-qa-browser-result.v1"), url: z.string(), viewports: z.array(z.object({ name: z.enum(["desktop", "tablet", "mobile"]), width: z.number().int().positive(), height: z.number().int().positive(), screenshot: z.string(), horizontalOverflow: z.boolean(), focusableCount: z.number().int().nonnegative(), consoleErrors: z.array(z.unknown()) }).strict()).length(3) }).strict().parse(JSON.parse(await readFile(join(directory, "result.json"), "utf8")));
    const viewports = [] as z.output<typeof webUiEvidenceSchema>["viewports"];
    for (const viewport of browserResult.viewports) {
      const source = join(directory, viewport.screenshot);
      const target = safeWorkspaceFile(workspace.path, `ui-qa-${viewport.name}.png`);
      const info = await stat(source);
      if (!info.isFile() || info.size < 1) throw new Error(`웹 UI QA ${viewport.name} screenshot이 비어 있습니다.`);
      await copyFile(source, target);
      viewports.push({ ...viewport, screenshot: `ui-qa-${viewport.name}.png`, screenshotSha256: sha256(await readFile(source)), screenshotBytes: info.size });
    }
    const evidence = webUiEvidenceSchema.parse({ schemaVersion: "web-ui-qa-evidence.v1", entrypoint: scenario.entrypoint, scenarioSha256: sha256(scenarioText), viewports });
    await writeFile(safeWorkspaceFile(workspace.path, "web-ui-qa-evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
    return evidence;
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

async function runProcess(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" });
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM");
    }, timeoutMs);
    child.stderr.on("data", (chunk: Buffer) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-2_000); });
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (!timedOut && code === 0) resolve();
      else reject(new Error(timedOut ? `게임 QA browser 실행 시간이 ${timeoutMs}ms를 초과했습니다.` : `게임 QA browser 종료 코드 ${code}: ${stderr}`));
    });
  });
}

function isSafeRelativePath(value: string): boolean {
  return !value.includes("\0") && !value.includes("\\") && !isAbsolute(value) && value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function safeWorkspaceFile(workspace: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) throw new Error("게임 QA artifact 경로가 안전하지 않습니다.");
  const candidate = join(workspace, relativePath);
  if (relative(workspace, candidate).startsWith("..")) throw new Error("게임 QA artifact 경로가 workspace 밖입니다.");
  return candidate;
}

async function readOptionalFile(path: string): Promise<string | null> {
  try { return await readFile(path, "utf8"); } catch { return null; }
}

function parseJsonOrNull(value: string | null): unknown | null {
  if (!value) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function parseJsonArray(value: string | null): unknown[] {
  const parsed = parseJsonOrNull(value);
  return Array.isArray(parsed) ? parsed : [];
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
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
