import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { curatedSkillSlugsForRole } from "../src/server/curated-skills.js";
import { compilePrompt } from "../src/worker/prompt.js";

test("Game Designer와 Reviewer는 역할별 큐레이션 Skill만 기본 배정한다", () => {
  const designer = curatedSkillSlugsForRole("agency-agents/game-development/game-designer", "Game Designer");
  const reviewer = curatedSkillSlugsForRole("legacy-system-prompt", "Reviewer");
  const uiDesigner = curatedSkillSlugsForRole("agency-agents/design/design-ui-designer", "UI Designer");
  const finishGate = curatedSkillSlugsForRole("agency-agents/design/design-ui-finish-gate-reviewer", "UI Finish-Gate Reviewer");

  assert.deepEqual(designer, ["game-core-loop", "game-balance-review", "game-playtest-evidence", "game-engine-decision"]);
  assert.deepEqual(reviewer, ["engineering-review-gate", "engineering-browser-evidence", "game-playtest-evidence", "engineering-debug-recovery"]);
  assert.deepEqual(uiDesigner, ["web-design-system", "web-visual-composition", "web-accessibility-foundations"]);
  assert.deepEqual(finishGate, ["web-visual-composition", "web-accessibility-foundations", "web-design-finish-gate", "engineering-review-gate", "engineering-browser-evidence", "game-playtest-evidence", "engineering-debug-recovery"]);
});

test("직원 prompt는 큐레이션 Skill의 목표·수락 기준·검증 계획과 엔진 프로필을 함께 고정한다", () => {
  const prompt = compilePrompt({
    companyMission: "검증 가능한 게임 회사를 운영한다.",
    agent: { name: "Mina", role: "Game Designer", roleTemplateName: "agency-agents/game-development/game-designer", roleTemplateMarkdown: "핵심 재미 루프를 설계한다.", agentOverlayMarkdown: "", departmentPolicy: null, allowedActions: ["기획"], allowedTools: ["filesystem"] },
    task: { title: "핵심 루프 설계", objective: "반복 플레이 가설을 만든다.", nextAction: "기술 계획을 기록한다.", status: "todo", engineProfile: "phaser_2d" },
    checkpoint: undefined,
    wiki: [],
    skills: [{ slug: "game-core-loop", title: "게임 핵심 재미 루프 설계", description: "기획", contentMarkdown: "# 절차\n가설을 작성한다.", objective: "플레이어 행동을 검증한다.", acceptanceCriteria: ["핵심 루프 문서가 있다."], verificationPlan: ["browser QA를 실행한다."], originName: "Donchitos/Claude-Code-Game-Studios", originRevision: "984023ddac0d5e27624f2baacde6105e45de375f" }]
  });

  assert.match(prompt, /게임 엔진 프로필: phaser_2d/);
  assert.match(prompt, /수락 기준:\n- 핵심 루프 문서가 있다\./);
  assert.match(prompt, /검증 방법:\n- browser QA를 실행한다\./);
  assert.match(prompt, /Donchitos\/Claude-Code-Game-Studios @ 984023ddac0d/);
});

test("큐레이션 migration은 provenance와 역할별 기본 배정, 프로젝트 엔진 프로필을 함께 설치한다", async () => {
  const migration = await readFile(new URL("../db/migrations/040_curated_skill_catalog.sql", import.meta.url), "utf8");
  assert.match(migration, /ADD COLUMN origin_revision TEXT/);
  assert.match(migration, /skills_import_provenance_check/);
  assert.match(migration, /ADD COLUMN game_engine_profile TEXT NOT NULL DEFAULT 'auto'/);
  assert.match(migration, /INSERT INTO public\.agent_skill_assignments/);
  assert.match(migration, /game-playtest-evidence/);
});

test("웹 디자인 품질 migration은 시스템·가독성·독립 finish gate를 모두 고정한다", async () => {
  const migration = await readFile(new URL("../db/migrations/041_web_design_quality_loop.sql", import.meta.url), "utf8");
  assert.match(migration, /web-design-system/);
  assert.match(migration, /web-visual-composition/);
  assert.match(migration, /web-accessibility-foundations/);
  assert.match(migration, /web-design-finish-gate/);
  assert.match(migration, /1440px.*768px.*390px/s);
  assert.match(migration, /Before → After → Why/);
});
