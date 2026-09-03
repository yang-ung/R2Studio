import assert from "node:assert/strict";
import test from "node:test";
import { HostCodexOauthCandidateWriterProvider, createHostCodexOauthCandidateWriterProvider } from "../src/runner/host-codex-oauth-candidate-writer-provider.js";

const token = "0123456789abcdef0123456789abcdef";

test("host Codex OAuth writer는 publishing candidate subpath만 bridge로 전달한다", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    requests.push(init ? { url: String(input), init } : { url: String(input) });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  const provider = new HostCodexOauthCandidateWriterProvider({
    endpoint: new URL("http://host.docker.internal:3004/v1/candidate-writer"), token, candidateRoot: "/runner-candidates", fetchImpl: fetchImpl as typeof fetch
  });
  await provider.assertAvailable();
  await provider.writeCandidate({ workspacePath: "/runner-candidates/.publishing/123e4567-e89b-12d3-a456-426614174000/workspace", instruction: "src/index.ts를 최소 변경해 타입 오류를 수정하십시오.", maxRuntimeSeconds: 30 });
  assert.equal(requests[0]?.url, "http://host.docker.internal:3004/health");
  assert.deepEqual(JSON.parse(String(requests[1]?.init?.body)), { workspaceSubpath: ".publishing/123e4567-e89b-12d3-a456-426614174000/workspace", instruction: "src/index.ts를 최소 변경해 타입 오류를 수정하십시오.", maxRuntimeSeconds: 30 });
  await assert.rejects(provider.writeCandidate({ workspacePath: "/runner-candidates/candidates/123e4567-e89b-12d3-a456-426614174000/workspace", instruction: "src/index.ts를 최소 변경해 타입 오류를 수정하십시오.", maxRuntimeSeconds: 30 }));
});

test("Codex OAuth bridge 설정은 URL과 token을 함께 요구한다", () => {
  assert.throws(() => createHostCodexOauthCandidateWriterProvider({ R2STUDIO_CODEX_CANDIDATE_WRITER_BRIDGE_URL: "http://host.docker.internal:3004/v1/candidate-writer" }, "/runner-candidates"));
  assert.throws(() => createHostCodexOauthCandidateWriterProvider({ R2STUDIO_CODEX_CANDIDATE_WRITER_BRIDGE_URL: "https://api.openai.com/v1/candidate-writer", R2STUDIO_CODEX_CANDIDATE_WRITER_BRIDGE_TOKEN: token }, "/runner-candidates"));
});
