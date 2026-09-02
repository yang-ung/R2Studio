import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { CodexCliRuntime, LocalCodexOauthReadOnlyRuntime, codexExecutionBridgeConfigured, codexRunDirectoryPrefix, loadCodexExecutionBridgeConfig, localCodexOauthExperimentalEnabled, localCodexOauthReadOnlyPolicyError, localCodexOauthWorkspaceWriteExperimentalEnabled, runtimeResultJsonSchema, runtimeResultSchema, workspaceReferenceForAgent, type RuntimeAgent } from "../src/worker/runtime.js";
import { WorkspacePolicyError } from "../src/worker/workspace-policy.js";

type SettledResult<T> =
  | { kind: "fulfilled"; value: T }
  | { kind: "rejected"; reason: unknown }
  | { kind: "timeout" };

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<SettledResult<T>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ kind: "fulfilled", value });
      },
      (reason: unknown) => {
        clearTimeout(timer);
        resolve({ kind: "rejected", reason });
      }
    );
  });
}

async function killRecordedProcess(path: string): Promise<void> {
  try {
    const pid = Number((await readFile(path, "utf8")).trim());
    if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
  } catch {
    // timeout 회귀가 있어도 테스트가 orphan process를 남기지 않게 최선으로 정리한다.
  }
}

async function waitForFile(path: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await stat(path);
      return;
    } catch {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`테스트 프로세스가 ${timeoutMs}ms 안에 ${path} 파일을 만들지 않았습니다.`);
}

function restoreEnvironment(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test("workspace 미지정 Runtime은 slug 기반 논리 workspace reference를 사용한다", () => {
  assert.deepEqual(workspaceReferenceForAgent({ slug: "builder", workspacePath: null }), { rootKey: "agents", relativePath: "builder/workspace" });
});

test("legacy raw workspace_path는 Runtime 실행 reference로 승격되지 않는다", () => {
  assert.throws(
    () => workspaceReferenceForAgent({ slug: "builder", workspacePath: "/private/legacy-workspace", workspaceRootKey: null, workspaceRelativePath: null }),
    (error: unknown) => error instanceof WorkspacePolicyError && error.code === "REFERENCE_INVALID"
  );
});

test("Runtime checkpoint artifact는 workspace 상대 경로 또는 안전한 HTTPS URL만 허용한다", () => {
  const valid = { summary: "결과", checkpoint: { artifacts: ["reports/verification.md", "https://evidence.example.test/report"], verification: [], blockers: [], nextAction: "검토한다" } };
  assert.equal(runtimeResultSchema.safeParse(valid).success, true);
  for (const artifact of ["/private/report.md", "../report.md", "reports\\report.md", "https://user:secret@evidence.example.test/report", "https://evidence.example.test/report?token=secret", "http://evidence.example.test/report"]) {
    assert.equal(runtimeResultSchema.safeParse({ ...valid, checkpoint: { ...valid.checkpoint, artifacts: [artifact] } }).success, false, artifact);
  }
});

test("Codex 임시 실행 prefix는 agent slug의 path traversal을 제거한다", async () => {
  const prefix = codexRunDirectoryPrefix(`../../../../private/${String.fromCharCode(0)}-run`);
  const relativePrefix = relative(tmpdir(), prefix);
  assert.equal(relativePrefix.startsWith(".."), false);
  assert.doesNotMatch(relativePrefix, /[\\/]/);
  assert.match(relativePrefix, /^r2studio-[A-Za-z0-9_-]+-$/);
  const runDirectory = await mkdtemp(prefix);
  try {
    const relativeDirectory = relative(tmpdir(), runDirectory);
    assert.equal(relativeDirectory.startsWith(".."), false);
    assert.doesNotMatch(relativeDirectory, /[\\/]/);
    assert.match(relativeDirectory, /^r2studio-[A-Za-z0-9_-]+$/);
  } finally {
    await rm(runDirectory, { recursive: true, force: true });
  }
});

test("Codex runtime은 직원별 workspace와 CODEX_HOME으로 구조화된 결과를 받고 성공 임시 파일을 정리한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-codex-test-"));
  const executable = join(root, "fake-codex.sh");
  await writeFile(executable, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$PWD/codex-args-seen.txt\"\nschema=''\nout=''\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--output-schema\" ]; then schema=\"$2\"; shift 2; continue; fi\n  if [ \"$1\" = \"--output-last-message\" ]; then out=\"$2\"; shift 2; continue; fi\n  shift\ndone\nprintf '%s\\n%s' \"$schema\" \"$out\" > \"$PWD/codex-run-paths-seen.txt\"\nprintf '%s' '{\"summary\":\"mock codex completed\",\"checkpoint\":{\"artifacts\":[\"artifact\"],\"verification\":[\"test\"],\"blockers\":[],\"nextAction\":\"review\"}}' > \"$out\"\nprintf '%s' \"$CODEX_HOME\" > \"$PWD/codex-home-seen.txt\"\nprintf '%s|%s' \"${DATABASE_URL:-}\" \"${LLM_RUNTIME_TOKEN:-}\" > \"$PWD/runtime-env-seen.txt\"\n", "utf8");
  await chmod(executable, 0o755);
  const agent: RuntimeAgent = { id: "agent-1", slug: "builder", name: "Builder", role: "Builder", runtimeType: "codex_cli", model: null, workspacePath: null, workspaceRootKey: "test", workspaceRelativePath: "workspace", codexHomePath: join(root, "legacy-codex-home"), maxRuntimeSeconds: 30, maxMonthlyCents: 100, monthlySpendCents: 0, estimatedRunCents: 1, allowedTools: ["filesystem", "test"] };
  const priorDatabaseUrl = process.env.DATABASE_URL;
  const priorRuntimeToken = process.env.LLM_RUNTIME_TOKEN;
  const priorWorkspaceRoots = process.env.R2STUDIO_WORKSPACE_ROOTS_JSON;
  const priorContainerSandbox = process.env.CODEX_USE_CONTAINER_SANDBOX;
  process.env.DATABASE_URL = "postgresql://secret:secret@db:5432/r2studio";
  process.env.LLM_RUNTIME_TOKEN = "runtime-secret";
  process.env.R2STUDIO_WORKSPACE_ROOTS_JSON = JSON.stringify({ test: root });
  process.env.CODEX_USE_CONTAINER_SANDBOX = "true";
  try {
    const result = await new CodexCliRuntime(executable).run({ prompt: "do work", agent, task: null, wiki: [], skills: [] });
    assert.equal(result.summary, "mock codex completed");
    assert.equal((await readFile(join(root, "workspace", "codex-home-seen.txt"), "utf8")), join(await realpath(root), "workspace", ".r2studio-codex-home"));
    assert.equal((await readFile(join(root, "workspace", "runtime-env-seen.txt"), "utf8")), "|");
    assert.match(await readFile(join(root, "workspace", "codex-args-seen.txt"), "utf8"), /--sandbox\nworkspace-write\n/);
    const [schemaPath, outputPath] = (await readFile(join(root, "workspace", "codex-run-paths-seen.txt"), "utf8")).split("\n");
    assert.ok(schemaPath);
    assert.ok(outputPath);
    assert.equal(dirname(schemaPath), dirname(outputPath));
    await assert.rejects(stat(dirname(schemaPath)), { code: "ENOENT" });
  } finally {
    restoreEnvironment("DATABASE_URL", priorDatabaseUrl);
    restoreEnvironment("LLM_RUNTIME_TOKEN", priorRuntimeToken);
    restoreEnvironment("R2STUDIO_WORKSPACE_ROOTS_JSON", priorWorkspaceRoots);
    restoreEnvironment("CODEX_USE_CONTAINER_SANDBOX", priorContainerSandbox);
    await rm(root, { recursive: true, force: true });
  }
});

test("로컬 OAuth Codex runtime은 host OAuth 위치를 바꾸지 않고 read-only ephemeral 옵션을 고정한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-local-oauth-test-"));
  const workspace = join(root, "workspace");
  const executable = join(root, "fake-codex.sh");
  await mkdir(workspace);
  await writeFile(executable, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$PWD/local-oauth-args.txt\"\nout=''\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--output-last-message\" ]; then out=\"$2\"; shift 2; continue; fi\n  shift\ndone\nprintf '%s|%s' \"${CODEX_HOME:-}\" \"${OPENAI_API_KEY:-}\" > \"$PWD/local-oauth-env.txt\"\nprintf '%s' '{\"summary\":\"readonly research completed\",\"checkpoint\":{\"artifacts\":[],\"verification\":[],\"blockers\":[],\"nextAction\":\"review\"}}' > \"$out\"\n", "utf8");
  await chmod(executable, 0o755);
  const priorRoots = process.env.R2STUDIO_WORKSPACE_ROOTS_JSON;
  const priorCodexHome = process.env.CODEX_HOME;
  const priorApiKey = process.env.OPENAI_API_KEY;
  process.env.R2STUDIO_WORKSPACE_ROOTS_JSON = JSON.stringify({ test: root });
  process.env.CODEX_HOME = join(root, "must-not-reach-child");
  process.env.OPENAI_API_KEY = "must-not-reach-child";
  const agent: RuntimeAgent = { id: "agent-1", slug: "researcher", name: "Researcher", role: "Researcher", runtimeType: "codex_cli", model: null, workspacePath: null, workspaceRootKey: "test", workspaceRelativePath: "workspace", codexHomePath: null, maxRuntimeSeconds: 30, maxMonthlyCents: 100, monthlySpendCents: 0, estimatedRunCents: 1, allowedTools: ["filesystem"] };
  try {
    const result = await new LocalCodexOauthReadOnlyRuntime(executable).run({ prompt: "research", agent, task: null, wiki: [], skills: [] });
    assert.equal(result.summary, "readonly research completed");
    assert.equal(await readFile(join(workspace, "local-oauth-env.txt"), "utf8"), "|");
    const args = await readFile(join(workspace, "local-oauth-args.txt"), "utf8");
    assert.match(args, /--ephemeral/);
    assert.match(args, /--ignore-user-config/);
    assert.match(args, /--sandbox\nread-only/);
    assert.match(args, /--model\ngpt-5\.3-codex-spark/);
  } finally {
    restoreEnvironment("R2STUDIO_WORKSPACE_ROOTS_JSON", priorRoots);
    restoreEnvironment("CODEX_HOME", priorCodexHome);
    restoreEnvironment("OPENAI_API_KEY", priorApiKey);
    await rm(root, { recursive: true, force: true });
  }
});

test("로컬 OAuth 실험 플래그는 정확히 1일 때만 켜진다", () => {
  assert.equal(localCodexOauthExperimentalEnabled({ R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL: "1" }), true);
  assert.equal(localCodexOauthExperimentalEnabled({ R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL: "true" }), false);
  assert.equal(localCodexOauthWorkspaceWriteExperimentalEnabled({ R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL: "1", R2STUDIO_LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_EXPERIMENTAL: "1" }), true);
  assert.equal(localCodexOauthWorkspaceWriteExperimentalEnabled({ R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL: "1", R2STUDIO_LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_EXPERIMENTAL: "true" }), false);
});

test("workspace write 모드에서는 로컬 OAuth Runtime이 workspace 도구를 허용한다", () => {
  const priorExperimental = process.env.R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL;
  const priorWrite = process.env.R2STUDIO_LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_EXPERIMENTAL;
  process.env.R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL = "1";
  process.env.R2STUDIO_LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_EXPERIMENTAL = "1";
  try { assert.equal(localCodexOauthReadOnlyPolicyError(["filesystem", "git", "test"]), undefined); } finally { restoreEnvironment("R2STUDIO_LOCAL_CODEX_OAUTH_EXPERIMENTAL", priorExperimental); restoreEnvironment("R2STUDIO_LOCAL_CODEX_OAUTH_WORKSPACE_WRITE_EXPERIMENTAL", priorWrite); }
});

test("호스트 Codex 실행 bridge는 local runtime endpoint와 token을 함께 요구한다", () => {
  assert.equal(codexExecutionBridgeConfigured({}), false);
  assert.equal(codexExecutionBridgeConfigured({ R2STUDIO_CODEX_EXECUTION_BRIDGE_URL: "http://host.docker.internal:3004/v1/runtime" }), true);
  assert.throws(() => loadCodexExecutionBridgeConfig({ R2STUDIO_CODEX_EXECUTION_BRIDGE_URL: "http://host.docker.internal:3004/v1/runtime" }), /함께 설정/);
  assert.throws(() => loadCodexExecutionBridgeConfig({ R2STUDIO_CODEX_EXECUTION_BRIDGE_URL: "https://runtime.example.test/v1/runtime", R2STUDIO_CODEX_EXECUTION_BRIDGE_TOKEN: "a".repeat(32) }), /host\.docker\.internal/);
  assert.deepEqual(loadCodexExecutionBridgeConfig({ R2STUDIO_CODEX_EXECUTION_BRIDGE_URL: "http://host.docker.internal:3004/v1/runtime", R2STUDIO_CODEX_EXECUTION_BRIDGE_TOKEN: "a".repeat(32) }), {
    endpoint: "http://host.docker.internal:3004/v1/runtime",
    healthEndpoint: "http://host.docker.internal:3004/health",
    token: "a".repeat(32)
  });
});

test("Codex 결과 schema는 협업 요청과 검증 결속 학습 후보 배열을 명시한다", () => {
  const schema = runtimeResultJsonSchema() as { required?: string[]; properties?: Record<string, unknown> };
  assert.ok(schema.required?.includes("collaborationRequests"));
  assert.ok(schema.properties?.collaborationRequests);
  assert.ok(schema.required?.includes("learningCandidates"));
  assert.ok(schema.properties?.learningCandidates);
});

test("학습 후보는 target별 strict payload와 scope 제약을 강제한다", () => {
  const valid = runtimeResultSchema.safeParse({
    summary: "검증 완료",
    learningCandidates: [{
      targetKind: "skill", scope: "project", title: "검증 규칙", rationale: "반복된 실패를 예방한다.", expectedOutcome: "다음 실행에서 누락을 줄인다.",
      payload: { slug: "verification-rule", description: "검증 순서를 강제하는 Skill", contentMarkdown: "## 절차\n검증 명령을 실행하고 근거를 남긴다.", scopeRef: null, targetAgentSlugs: ["builder"] }
    }]
  });
  assert.equal(valid.success, true);
  const invalid = runtimeResultSchema.safeParse({
    summary: "검증 완료",
    learningCandidates: [{
      targetKind: "skill", scope: "issue", title: "검증 규칙", rationale: "반복된 실패를 예방한다.", expectedOutcome: "다음 실행에서 누락을 줄인다.",
      payload: { slug: "verification-rule", description: "검증 순서를 강제하는 Skill", contentMarkdown: "## 절차\n검증 명령을 실행하고 근거를 남긴다.", scopeRef: null, targetAgentSlugs: ["builder"] }
    }]
  });
  assert.equal(invalid.success, false);
});

test("Codex 실패 run도 schema와 result 임시 디렉터리를 정리한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-codex-failure-test-"));
  const executable = join(root, "failing-codex.sh");
  await writeFile(executable, "#!/bin/sh\nschema=''\nout=''\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"--output-schema\" ]; then schema=\"$2\"; shift 2; continue; fi\n  if [ \"$1\" = \"--output-last-message\" ]; then out=\"$2\"; shift 2; continue; fi\n  shift\ndone\nprintf '%s\\n%s' \"$schema\" \"$out\" > \"$PWD/codex-failure-run-paths.txt\"\nexit 17\n", "utf8");
  await chmod(executable, 0o755);
  const priorWorkspaceRoots = process.env.R2STUDIO_WORKSPACE_ROOTS_JSON;
  process.env.R2STUDIO_WORKSPACE_ROOTS_JSON = JSON.stringify({ test: root });
  const agent: RuntimeAgent = { id: "agent-1", slug: "builder", name: "Builder", role: "Builder", runtimeType: "codex_cli", model: null, workspacePath: null, workspaceRootKey: "test", workspaceRelativePath: "workspace", codexHomePath: null, maxRuntimeSeconds: 30, maxMonthlyCents: 100, monthlySpendCents: 0, estimatedRunCents: 1, allowedTools: [] };
  try {
    await assert.rejects(
      () => new CodexCliRuntime(executable).run({ prompt: "do work", agent, task: null, wiki: [], skills: [] }),
      /Codex CLI 실행 실패: .*exit=17/
    );
    const [schemaPath, outputPath] = (await readFile(join(root, "workspace", "codex-failure-run-paths.txt"), "utf8")).split("\n");
    assert.ok(schemaPath);
    assert.ok(outputPath);
    assert.equal(dirname(schemaPath), dirname(outputPath));
    await assert.rejects(stat(dirname(schemaPath)), { code: "ENOENT" });
  } finally {
    restoreEnvironment("R2STUDIO_WORKSPACE_ROOTS_JSON", priorWorkspaceRoots);
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex timeout은 process group에 SIGTERM 뒤 SIGKILL을 보내고 유한 시간에 실패한다", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-codex-timeout-test-"));
  const executable = join(root, "timeout-codex.mjs");
  await writeFile(executable, `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync("timeout-main.pid", String(process.pid));\nprocess.on("SIGTERM", () => writeFileSync("timeout-sigterm.txt", "SIGTERM"));\nsetInterval(() => {}, 1_000);\n`, "utf8");
  await chmod(executable, 0o755);
  const priorWorkspaceRoots = process.env.R2STUDIO_WORKSPACE_ROOTS_JSON;
  process.env.R2STUDIO_WORKSPACE_ROOTS_JSON = JSON.stringify({ test: root });
  const agent: RuntimeAgent = { id: "agent-1", slug: "builder", name: "Builder", role: "Builder", runtimeType: "codex_cli", model: null, workspacePath: null, workspaceRootKey: "test", workspaceRelativePath: "workspace", codexHomePath: null, maxRuntimeSeconds: 1, maxMonthlyCents: 100, monthlySpendCents: 0, estimatedRunCents: 1, allowedTools: [] };
  const workspace = join(root, "workspace");
  try {
    const outcome = await settleWithin(new CodexCliRuntime(executable).run({ prompt: "do work", agent, task: null, wiki: [], skills: [] }), 4_000);
    if (outcome.kind === "timeout") {
      await killRecordedProcess(join(workspace, "timeout-main.pid"));
      assert.fail("Codex timeout이 4초 안에 종료되지 않았습니다.");
    }
    assert.equal(outcome.kind, "rejected");
    assert.match(String(outcome.reason), /시간 제한/);
    assert.match(String(outcome.reason), /signal=SIGKILL/);
    assert.equal(await readFile(join(workspace, "timeout-sigterm.txt"), "utf8"), "SIGTERM");
  } finally {
    await killRecordedProcess(join(workspace, "timeout-main.pid"));
    restoreEnvironment("R2STUDIO_WORKSPACE_ROOTS_JSON", priorWorkspaceRoots);
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex runtime은 Worker 취소 신호에서 process group을 종료한다", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-codex-cancel-test-"));
  const executable = join(root, "cancel-codex.mjs");
  await writeFile(executable, `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync("cancel-main.pid", String(process.pid));\nprocess.on("SIGTERM", () => writeFileSync("cancel-sigterm.txt", "SIGTERM"));\nsetInterval(() => {}, 1_000);\n`, "utf8");
  await chmod(executable, 0o755);
  const priorWorkspaceRoots = process.env.R2STUDIO_WORKSPACE_ROOTS_JSON;
  process.env.R2STUDIO_WORKSPACE_ROOTS_JSON = JSON.stringify({ test: root });
  const agent: RuntimeAgent = { id: "agent-1", slug: "builder", name: "Builder", role: "Builder", runtimeType: "codex_cli", model: null, workspacePath: null, workspaceRootKey: "test", workspaceRelativePath: "workspace", codexHomePath: null, maxRuntimeSeconds: 30, maxMonthlyCents: 100, monthlySpendCents: 0, estimatedRunCents: 1, allowedTools: [] };
  const workspace = join(root, "workspace");
  const controller = new AbortController();
  try {
    const running = new CodexCliRuntime(executable).run({ prompt: "do work", agent, task: null, wiki: [], skills: [], signal: controller.signal });
    await waitForFile(join(workspace, "cancel-main.pid"));
    controller.abort(new Error("operator_cancelled"));
    const outcome = await settleWithin(running, 4_000);
    if (outcome.kind === "timeout") {
      await killRecordedProcess(join(workspace, "cancel-main.pid"));
      assert.fail("Codex 취소가 4초 안에 종료되지 않았습니다.");
    }
    assert.equal(outcome.kind, "rejected");
    assert.match(String(outcome.reason), /Worker 취소 신호/);
    assert.equal(await readFile(join(workspace, "cancel-sigterm.txt"), "utf8"), "SIGTERM");
  } finally {
    await killRecordedProcess(join(workspace, "cancel-main.pid"));
    restoreEnvironment("R2STUDIO_WORKSPACE_ROOTS_JSON", priorWorkspaceRoots);
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex timeout은 close 이벤트를 잃어도 bounded error로 반환한다", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-codex-close-test-"));
  const executable = join(root, "close-stall-codex.mjs");
  await writeFile(executable, `#!${process.execPath}\nimport { spawn } from "node:child_process";\nimport { writeFileSync } from "node:fs";\nwriteFileSync("timeout-main.pid", String(process.pid));\nconst escaped = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], { detached: true, stdio: "inherit" });\nwriteFileSync("timeout-escaped.pid", String(escaped.pid));\nescaped.unref();\nsetInterval(() => {}, 1_000);\n`, "utf8");
  await chmod(executable, 0o755);
  const priorWorkspaceRoots = process.env.R2STUDIO_WORKSPACE_ROOTS_JSON;
  process.env.R2STUDIO_WORKSPACE_ROOTS_JSON = JSON.stringify({ test: root });
  const agent: RuntimeAgent = { id: "agent-1", slug: "builder", name: "Builder", role: "Builder", runtimeType: "codex_cli", model: null, workspacePath: null, workspaceRootKey: "test", workspaceRelativePath: "workspace", codexHomePath: null, maxRuntimeSeconds: 1, maxMonthlyCents: 100, monthlySpendCents: 0, estimatedRunCents: 1, allowedTools: [] };
  const workspace = join(root, "workspace");
  try {
    const outcome = await settleWithin(new CodexCliRuntime(executable).run({ prompt: "do work", agent, task: null, wiki: [], skills: [] }), 4_000);
    if (outcome.kind === "timeout") assert.fail("Codex close event 누락 시 호출자가 4초 안에 반환되지 않았습니다.");
    assert.equal(outcome.kind, "rejected");
    assert.match(String(outcome.reason), /close 이벤트가 도착하지 않았습니다/);
  } finally {
    await killRecordedProcess(join(workspace, "timeout-main.pid"));
    await killRecordedProcess(join(workspace, "timeout-escaped.pid"));
    restoreEnvironment("R2STUDIO_WORKSPACE_ROOTS_JSON", priorWorkspaceRoots);
    await rm(root, { recursive: true, force: true });
  }
});
