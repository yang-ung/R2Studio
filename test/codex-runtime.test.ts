import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CodexCliRuntime, resolveWorkspacePath, type RuntimeAgent } from "../src/worker/runtime.js";

test("workspace 미지정 Runtime과 verifier는 slug 기반 기본 경로를 공유한다", () => {
  assert.equal(resolveWorkspacePath({ slug: "builder", workspacePath: null }), resolve(process.cwd(), "runtime", "agents", "builder", "workspace"));
});

test("Codex runtime은 직원별 workspace와 CODEX_HOME으로 구조화된 결과를 받는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-codex-test-"));
  const executable = join(root, "fake-codex.sh");
  await writeFile(executable, "#!/bin/sh\nout=''\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--output-last-message\" ]; then out=\"$2\"; shift 2; continue; fi\n  shift\ndone\nprintf '%s' '{\"summary\":\"mock codex completed\",\"checkpoint\":{\"artifacts\":[\"artifact\"],\"verification\":[\"test\"],\"blockers\":[],\"nextAction\":\"review\"}}' > \"$out\"\nprintf '%s' \"$CODEX_HOME\" > \"$PWD/codex-home-seen.txt\"\nprintf '%s|%s' \"${DATABASE_URL:-}\" \"${LLM_RUNTIME_TOKEN:-}\" > \"$PWD/runtime-env-seen.txt\"\n", "utf8");
  await chmod(executable, 0o755);
  const agent: RuntimeAgent = { id: "agent-1", slug: "builder", name: "Builder", role: "Builder", runtimeType: "codex_cli", model: null, workspacePath: join(root, "workspace"), codexHomePath: join(root, "codex-home"), maxRuntimeSeconds: 30, maxMonthlyCents: 100, monthlySpendCents: 0, estimatedRunCents: 1, allowedTools: ["filesystem", "test"] };
  const priorDatabaseUrl = process.env.DATABASE_URL;
  const priorRuntimeToken = process.env.LLM_RUNTIME_TOKEN;
  process.env.DATABASE_URL = "postgresql://secret:secret@db:5432/r2studio";
  process.env.LLM_RUNTIME_TOKEN = "runtime-secret";
  try {
    const result = await new CodexCliRuntime(executable).run({ prompt: "do work", agent, task: null, wiki: [], skills: [] });
    assert.equal(result.summary, "mock codex completed");
    assert.equal((await readFile(join(root, "workspace", "codex-home-seen.txt"), "utf8")), agent.codexHomePath);
    assert.equal((await readFile(join(root, "workspace", "runtime-env-seen.txt"), "utf8")), "|");
  } finally {
    if (priorDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = priorDatabaseUrl;
    if (priorRuntimeToken === undefined) delete process.env.LLM_RUNTIME_TOKEN;
    else process.env.LLM_RUNTIME_TOKEN = priorRuntimeToken;
  }
});
