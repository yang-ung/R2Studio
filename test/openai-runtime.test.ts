import assert from "node:assert/strict";
import test from "node:test";
import type OpenAI from "openai";
import { OpenAIResponsesRuntime, type RuntimeAgent } from "../src/worker/runtime.js";

test("OpenAI Responses runtime은 구조화된 모델 결과를 heartbeat 결과로 검증한다", async () => {
  const client = { responses: { create: async () => ({ output_text: '{"summary":"mock openai completed","taskPatch":{"status":"in_review","nextAction":"review"}}' }) } } as unknown as Pick<OpenAI, "responses">;
  const agent: RuntimeAgent = { id: "cto", slug: "cto", name: "Ada", role: "CTO", runtimeType: "openai_responses", model: "gpt-test", workspacePath: null, codexHomePath: null, maxRuntimeSeconds: 30, maxMonthlyCents: 100, monthlySpendCents: 0, estimatedRunCents: 1, allowedTools: [] };
  const result = await new OpenAIResponsesRuntime(undefined, client).run({ prompt: "test", agent, task: null, wiki: [], skills: [] });
  assert.equal(result.summary, "mock openai completed");
  assert.equal(result.taskPatch?.status, "in_review");
});
