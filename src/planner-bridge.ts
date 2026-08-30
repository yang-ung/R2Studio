import { createHash, timingSafeEqual } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import express from "express";
import { z } from "zod";

const inputSchema = z.object({ instruction: z.string().trim().min(10).max(5_000), agents: z.array(z.object({ id: z.string().uuid(), name: z.string().trim().min(1).max(180), role: z.string().trim().min(1).max(180) }).strict()).min(1).max(100) }).strict();
const token = process.env.R2STUDIO_PLANNER_BRIDGE_TOKEN?.trim();
const port = Number.parseInt(process.env.R2STUDIO_PLANNER_BRIDGE_PORT ?? "3004", 10);
const model = process.env.R2STUDIO_PLANNER_CODEX_MODEL?.trim() || "gpt-5.3-codex-spark";
const codexBinary = process.env.R2STUDIO_CODEX_BIN?.trim() || "codex";

if (!token || token.length < 32) throw new Error("R2STUDIO_PLANNER_BRIDGE_TOKEN은 32자 이상이어야 합니다.");
if (!Number.isSafeInteger(port) || port < 1024 || port > 65_535) throw new Error("R2STUDIO_PLANNER_BRIDGE_PORT가 올바르지 않습니다.");

const app = express();
app.use(express.json({ limit: "64kb" }));
app.get("/health", (_request, response) => response.json({ ok: true, model }));
app.post("/v1/plan", async (request, response) => {
  const authorization = request.get("authorization");
  if (!authorization?.startsWith("Bearer ") || !sameSecret(authorization.slice(7), token)) return response.status(401).json({ error: "인증되지 않은 Planner 브리지 요청입니다." });
  const parsed = inputSchema.safeParse(request.body);
  if (!parsed.success) return response.status(400).json({ error: "Planner 브리지 입력 형식이 올바르지 않습니다." });
  try {
    response.json({ content: await runCodexPlanner(parsed.data) });
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : "Codex Planner 실패");
    response.status(502).json({ error: "Codex Planner가 계획을 만들지 못했습니다." });
  }
});
app.listen(port, "127.0.0.1", () => console.log(`R2Studio Planner bridge listening on 127.0.0.1:${port}`));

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

function sameSecret(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual).digest();
  const expectedHash = createHash("sha256").update(expected).digest();
  return timingSafeEqual(actualHash, expectedHash);
}
