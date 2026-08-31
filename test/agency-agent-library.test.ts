import assert from "node:assert/strict";
import test from "node:test";
import { listAgencyAgentTemplates, loadAgencyAgentTemplate } from "../src/server/agency-agent-library.js";

test("Agency Agents vendored snapshot은 고용 가능한 프롬프트 카탈로그만 노출한다", async () => {
  const templates = await listAgencyAgentTemplates();
  const frontend = templates.find((template) => template.slug === "engineering/engineering-frontend-developer");
  assert.ok(templates.length >= 250);
  assert.deepEqual(frontend, {
    slug: "engineering/engineering-frontend-developer",
    name: "Frontend Developer",
    description: "Expert frontend developer specializing in modern web technologies, React/Vue/Angular frameworks, UI implementation, and performance optimization",
    division: "engineering",
    sourcePath: "engineering/engineering-frontend-developer.md"
  });
  assert.equal(templates.some((template) => template.sourcePath.startsWith("scripts/")), false);
});

test("고용에 쓰는 Agency Agents 프롬프트는 고정 snapshot 파일에서만 읽는다", async () => {
  const template = await loadAgencyAgentTemplate("engineering/engineering-frontend-developer");
  assert.equal(template.name, "Frontend Developer");
  assert.match(template.prompt, /Frontend Developer Agent Personality/);
});
