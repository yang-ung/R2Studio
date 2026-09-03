import { isAbsolute, relative, resolve } from "node:path";
import { z } from "zod";
import type { CandidateWriterProvider } from "./candidate-writer-executor.js";

export const CODEX_CANDIDATE_WRITER_BRIDGE_URL_ENV = "R2STUDIO_CODEX_CANDIDATE_WRITER_BRIDGE_URL";
export const CODEX_CANDIDATE_WRITER_BRIDGE_TOKEN_ENV = "R2STUDIO_CODEX_CANDIDATE_WRITER_BRIDGE_TOKEN";

const candidateSubpathSchema = z.string().regex(/^\.publishing\/[0-9a-f-]{36}\/workspace$/u);
const requestSchema = z.object({ workspaceSubpath: candidateSubpathSchema, instruction: z.string().min(20).max(24_000), maxRuntimeSeconds: z.number().int().min(1).max(7_200) }).strict();

/** OAuth는 host bridge만 읽고 Runner는 candidate volume의 private subpath만 전달한다. */
export class HostCodexOauthCandidateWriterProvider implements CandidateWriterProvider {
  public constructor(private readonly options: { endpoint: URL; token: string; candidateRoot: string; fetchImpl?: typeof fetch }) {
    if (!isAbsolute(options.candidateRoot)) throw new Error("candidate root는 절대 경로여야 합니다.");
    if (Buffer.byteLength(options.token, "utf8") < 32) throw new Error("Codex candidate writer bridge token은 32 byte 이상이어야 합니다.");
    if (options.endpoint.protocol !== "http:" || !["host.docker.internal", "127.0.0.1", "localhost"].includes(options.endpoint.hostname)) throw new Error("Codex candidate writer bridge는 local HTTP endpoint만 허용합니다.");
  }

  public async assertAvailable(): Promise<void> {
    const health = new URL("/health", this.options.endpoint);
    const response = await (this.options.fetchImpl ?? fetch)(health, { headers: { authorization: `Bearer ${this.options.token}` }, signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new Error("host Codex OAuth candidate writer bridge가 준비되지 않았습니다.");
  }

  public async writeCandidate(input: { workspacePath: string; instruction: string; maxRuntimeSeconds: number }): Promise<void> {
    const root = resolve(this.options.candidateRoot);
    const workspace = resolve(input.workspacePath);
    const subpath = relative(root, workspace).replaceAll("\\", "/");
    const payload = requestSchema.parse({ workspaceSubpath: subpath, instruction: input.instruction, maxRuntimeSeconds: input.maxRuntimeSeconds });
    const response = await (this.options.fetchImpl ?? fetch)(this.options.endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${this.options.token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout((payload.maxRuntimeSeconds + 20) * 1_000)
    });
    if (!response.ok) throw new Error("host Codex OAuth candidate writer가 후보 변경을 만들지 못했습니다.");
  }
}

export function createHostCodexOauthCandidateWriterProvider(environment: NodeJS.ProcessEnv, candidateRoot: string): HostCodexOauthCandidateWriterProvider | undefined {
  const configuredUrl = environment[CODEX_CANDIDATE_WRITER_BRIDGE_URL_ENV]?.trim();
  const configuredToken = environment[CODEX_CANDIDATE_WRITER_BRIDGE_TOKEN_ENV]?.trim();
  const token = configuredToken || environment.R2STUDIO_PLANNER_BRIDGE_TOKEN?.trim();
  if (!configuredUrl && !configuredToken && !token) return undefined;
  if (!token) throw new Error(`${CODEX_CANDIDATE_WRITER_BRIDGE_TOKEN_ENV} 또는 R2STUDIO_PLANNER_BRIDGE_TOKEN이 필요합니다.`);
  const rawUrl = configuredUrl || "http://host.docker.internal:3004/v1/candidate-writer";
  let endpoint: URL;
  try { endpoint = new URL(rawUrl); } catch { throw new Error(`${CODEX_CANDIDATE_WRITER_BRIDGE_URL_ENV} 형식이 올바르지 않습니다.`); }
  if (endpoint.pathname !== "/v1/candidate-writer" || endpoint.search || endpoint.hash || endpoint.username || endpoint.password) throw new Error("Codex candidate writer bridge URL은 정확한 /v1/candidate-writer local endpoint여야 합니다.");
  return new HostCodexOauthCandidateWriterProvider({ endpoint, token, candidateRoot });
}
