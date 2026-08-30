import assert from "node:assert/strict";
import test from "node:test";
import { createCompanyPlan, PlannerUnavailableError } from "../src/server/company-planner.js";

const agents = [{ id: "00000000-0000-4000-8000-000000000101", name: "리서처", role: "researcher" }];

test("자연어 Planner는 모델 설정이 없으면 초안을 만들지 않고 중단한다", async () => {
  const originalKey = process.env.OPENAI_API_KEY;
  const originalModel = process.env.R2STUDIO_PLANNER_MODEL;
  delete process.env.OPENAI_API_KEY;
  delete process.env.R2STUDIO_PLANNER_MODEL;
  try {
    await assert.rejects(() => createCompanyPlan("신규 고객 확보 계획을 세워줘", agents), PlannerUnavailableError);
  } finally {
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = originalKey;
    if (originalModel === undefined) delete process.env.R2STUDIO_PLANNER_MODEL; else process.env.R2STUDIO_PLANNER_MODEL = originalModel;
  }
});

test("자연어 Planner는 등록되지 않은 직원 배정을 저장 전에 거부한다", async () => {
  const originalKey = process.env.OPENAI_API_KEY;
  const originalModel = process.env.R2STUDIO_PLANNER_MODEL;
  const originalFetch = globalThis.fetch;
  process.env.OPENAI_API_KEY = "test-key";
  process.env.R2STUDIO_PLANNER_MODEL = "test-model";
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ goal: { title: "신규 고객 확보", description: "신규 고객 확보를 위한 조사 목표입니다.", acceptanceCriteria: ["조사 결과를 검토한다"] }, issue: { title: "시장 조사", description: "고객 세그먼트를 조사하고 기록합니다.", acceptanceCriteria: ["조사 문서를 작성한다"], assigneeAgentId: "00000000-0000-4000-8000-000000000999", nextAction: "경쟁사를 조사한다" } }) } }] }), { status: 200 });
  try {
    await assert.rejects(() => createCompanyPlan("신규 고객 확보 계획을 세워줘", agents), PlannerUnavailableError);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = originalKey;
    if (originalModel === undefined) delete process.env.R2STUDIO_PLANNER_MODEL; else process.env.R2STUDIO_PLANNER_MODEL = originalModel;
  }
});
