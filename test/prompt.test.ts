import assert from "node:assert/strict";
import test from "node:test";
import { selectWiki } from "../src/worker/prompt.js";

test("Wiki 선택기는 범위와 만료를 적용하고 정책을 우선한다", () => {
  const pages = [
    { path: "company/policy", title: "정책", bodyMarkdown: "x", scope: "company" as const, scopeRef: null, tags: [], authority: "policy" as const, expiresAt: null, updatedAt: "2026-01-01T00:00:00Z" },
    { path: "project/core", title: "Core", bodyMarkdown: "x", scope: "project" as const, scopeRef: "core", tags: ["codex"], authority: "learned" as const, expiresAt: null, updatedAt: "2026-01-02T00:00:00Z" },
    { path: "expired", title: "Expired", bodyMarkdown: "x", scope: "company" as const, scopeRef: null, tags: [], authority: "reference" as const, expiresAt: "2020-01-01T00:00:00Z", updatedAt: "2026-01-03T00:00:00Z" }
  ];
  const selected = selectWiki(pages, { departmentSlug: "engineering", agentSlug: "builder", projectSlug: "core", taskText: "codex 실행" });
  assert.deepEqual(selected.map((page) => page.path), ["company/policy", "project/core"]);
});
