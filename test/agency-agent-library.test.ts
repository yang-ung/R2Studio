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
    divisionLabel: "엔지니어링",
    koreanDescription: "엔지니어링 분야의 Frontend Developer 역할입니다. 소프트웨어 구현·코드 품질 검토·테스트·성능 개선 관점에서 업무를 수행하고, 검토 가능한 결과를 정리합니다.",
    capabilities: ["소프트웨어 구현", "코드 품질 검토", "테스트·성능 개선"],
    sourcePath: "engineering/engineering-frontend-developer.md"
  });
  assert.equal(templates.some((template) => template.sourcePath.startsWith("scripts/")), false);
});

test("고용에 쓰는 Agency Agents 프롬프트는 고정 snapshot 파일에서만 읽는다", async () => {
  const template = await loadAgencyAgentTemplate("engineering/engineering-frontend-developer");
  assert.equal(template.name, "Frontend Developer");
  assert.match(template.prompt, /Frontend Developer Agent Personality/);
});
