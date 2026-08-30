import { z } from "zod";

const planSchema = z.object({
  goal: z.object({
    title: z.string().trim().min(3).max(180),
    description: z.string().trim().min(10).max(5_000),
    acceptanceCriteria: z.array(z.string().trim().min(3).max(1_000)).min(1).max(8)
  }).strict(),
  issue: z.object({
    title: z.string().trim().min(3).max(180),
    description: z.string().trim().min(10).max(10_000),
    acceptanceCriteria: z.array(z.string().trim().min(3).max(1_000)).min(1).max(8),
    assigneeAgentId: z.string().uuid(),
    nextAction: z.string().trim().min(3).max(1_000)
  }).strict()
}).strict();

export type CompanyPlan = z.output<typeof planSchema>;
export interface PlannerAgent {
  id: string;
  name: string;
  role: string;
}

/**
 * 자연어 지시는 외부 모델에 최소 문맥만 보내고, 저장 전에는 서버 schema로 다시 제한한다.
 * 모델이 실행 권한·도구·예산을 정하지 못하게 해 사용자 요청이 곧바로 권한 상승이 되는 것을 막는다.
 */
export async function createCompanyPlan(instruction: string, agents: readonly PlannerAgent[]): Promise<CompanyPlan> {
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  const model = process.env.R2STUDIO_PLANNER_MODEL?.trim();
  if (agents.length === 0) throw new PlannerUnavailableError("계획을 맡길 활성 직원이 없습니다.");
  const content = apiKey && model ? await planWithOpenAi(instruction, agents, apiKey, model) : await planWithLocalCodex(instruction, agents);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(content);
  } catch {
    throw new PlannerUnavailableError("LLM 계획 응답이 JSON 형식이 아닙니다.");
  }
  const parsed = planSchema.safeParse(parsedJson);
  if (!parsed.success) throw new PlannerUnavailableError("LLM 계획 응답이 R2Studio 계약 형식과 맞지 않습니다.");
  if (!agents.some((agent) => agent.id === parsed.data.issue.assigneeAgentId)) {
    throw new PlannerUnavailableError("LLM이 등록되지 않은 직원에게 업무를 배정하려 했습니다.");
  }
  return parsed.data;
}

async function planWithOpenAi(instruction: string, agents: readonly PlannerAgent[], apiKey: string, model: string): Promise<string> {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model, temperature: 0.2, response_format: { type: "json_object" }, messages: plannerMessages(instruction, agents) }),
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new PlannerUnavailableError(`LLM 계획 요청이 실패했습니다. (${response.status})`);
  const payload = await response.json() as { choices?: Array<{ message?: { content?: string | null } }> };
  const content = payload.choices?.[0]?.message?.content;
  if (!content) throw new PlannerUnavailableError("LLM 계획 응답에 내용이 없습니다.");
  return content;
}

async function planWithLocalCodex(instruction: string, agents: readonly PlannerAgent[]): Promise<string> {
  const bridgeUrl = process.env.R2STUDIO_PLANNER_BRIDGE_URL?.trim();
  const bridgeToken = process.env.R2STUDIO_PLANNER_BRIDGE_TOKEN?.trim();
  if (!bridgeUrl || !bridgeToken) throw new PlannerUnavailableError("LLM 계획 기능은 OpenAI 설정 또는 로컬 Codex Planner 브리지가 필요합니다.");
  let url: URL;
  try { url = new URL("/v1/plan", bridgeUrl); } catch { throw new PlannerUnavailableError("로컬 Codex Planner 브리지 URL이 올바르지 않습니다."); }
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "host.docker.internal"].includes(url.hostname)) throw new PlannerUnavailableError("로컬 Codex Planner 브리지는 localhost 계열 HTTP 주소만 허용합니다.");
  const response = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${bridgeToken}`, "content-type": "application/json" }, body: JSON.stringify({ instruction, agents }), signal: AbortSignal.timeout(45_000) });
  if (!response.ok) throw new PlannerUnavailableError(`로컬 Codex Planner 브리지가 요청을 처리하지 못했습니다. (${response.status})`);
  const payload = await response.json() as { content?: unknown };
  if (typeof payload.content !== "string" || payload.content.length === 0) throw new PlannerUnavailableError("로컬 Codex Planner 브리지 응답에 내용이 없습니다.");
  return payload.content;
}

function plannerMessages(instruction: string, agents: readonly PlannerAgent[]): Array<{ role: "system" | "user"; content: string }> {
  return [
    { role: "system", content: "당신은 회사 운영 계획자다. 사용자 지시를 하나의 검증 가능한 회사 목표와 그 목표를 시작하는 하나의 저위험 조사·계획 업무로 구체화한다. JSON만 반환한다. 업무는 외부 발송, 결제, 배포, 삭제, 권한 변경을 지시하지 않는다. assigneeAgentId는 제공된 직원 ID 하나를 그대로 사용한다. acceptanceCriteria는 사람이 검토 가능한 결과 기준만 쓴다." },
    { role: "user", content: JSON.stringify({ instruction, agents }) }
  ];
}

export class PlannerUnavailableError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PlannerUnavailableError";
  }
}
