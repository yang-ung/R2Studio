import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fingerprintVerifierWorkspace } from "../src/shared/verifier-workspace.js";
import { stageRunnerWorkspaces } from "../src/runner/workspace-stage.js";

test("runner staging은 verifier source에서 알려진 credential·생성물 경로를 제거한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  const targetRoot = join(root, "stage");
  try {
    await Promise.all([
      mkdir(join(agentSource, "lin", "workspace"), { recursive: true }),
      mkdir(join(agentSource, "lin", "codex-home"), { recursive: true }),
      mkdir(join(agentSource, "lin", ".r2studio-codex-home"), { recursive: true }),
      mkdir(join(projectSource, "src"), { recursive: true }),
      mkdir(join(projectSource, "node_modules", "ignored"), { recursive: true }),
      mkdir(join(projectSource, "coverage"), { recursive: true }),
      mkdir(join(projectSource, "web", "dist"), { recursive: true })
    ]);
    await Promise.all([
      writeFile(join(agentSource, "lin", "workspace", "notes.md"), "safe-agent-source", "utf8"),
      writeFile(join(agentSource, "lin", "codex-home", "auth.json"), "secret", "utf8"),
      writeFile(join(agentSource, "lin", ".r2studio-codex-home", "auth.json"), "secret", "utf8"),
      writeFile(join(projectSource, "package.json"), '{"name":"safe"}', "utf8"),
      writeFile(join(projectSource, "src", "index.ts"), "export const value = 1;", "utf8"),
      writeFile(join(projectSource, ".env"), "OPENAI_API_KEY=secret", "utf8"),
      writeFile(join(projectSource, ".envrc"), "export OPENAI_API_KEY=secret", "utf8"),
      writeFile(join(projectSource, ".npmrc"), "//registry.npmjs.org/:_authToken=secret", "utf8"),
      writeFile(join(projectSource, "node_modules", "ignored", "index.js"), "secret", "utf8"),
      writeFile(join(projectSource, "coverage", "report.json"), "generated", "utf8"),
      writeFile(join(projectSource, "runtime.log"), "generated", "utf8"),
      writeFile(join(projectSource, "web", "dist", "bundle.js"), "generated", "utf8")
    ]);

    const result = await stageRunnerWorkspaces({ agentSource, projectSource, targetRoot });
    assert.equal(await readFile(join(targetRoot, "agents", "lin", "workspace", "notes.md"), "utf8"), "safe-agent-source");
    assert.equal(await readFile(join(targetRoot, "projects", "default", "src", "index.ts"), "utf8"), "export const value = 1;");
    assert.equal(result.stagedAgents, 1);
    assert.equal(result.stagedProjectFiles, 2);
    assert.ok(result.excludedEntries >= 8);
    assert.equal(
      await fingerprintVerifierWorkspace(projectSource),
      await fingerprintVerifierWorkspace(join(targetRoot, "projects", "default"))
    );
    await assert.rejects(access(join(targetRoot, "agents", "lin", "codex-home", "auth.json")));
    await assert.rejects(access(join(targetRoot, "agents", "lin", ".r2studio-codex-home", "auth.json")));
    await assert.rejects(access(join(targetRoot, "projects", "default", ".env")));
    await assert.rejects(access(join(targetRoot, "projects", "default", ".envrc")));
    await assert.rejects(access(join(targetRoot, "projects", "default", ".npmrc")));
    await assert.rejects(access(join(targetRoot, "projects", "default", "node_modules", "ignored", "index.js")));
    await assert.rejects(access(join(targetRoot, "projects", "default", "coverage", "report.json")));
    await assert.rejects(access(join(targetRoot, "projects", "default", "runtime.log")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner staging은 source symbolic link와 source 내부 target을 fail-closed 한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-link-"));
  const agentSource = join(root, "agents");
  const projectSource = join(root, "project");
  try {
    await Promise.all([mkdir(agentSource), mkdir(projectSource)]);
    await symlink("/etc/passwd", join(projectSource, "external"));
    await assert.rejects(
      stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: join(root, "stage") }),
      (error: unknown) => error instanceof Error && error.message.includes("symbolic link")
    );
    await assert.rejects(
      stageRunnerWorkspaces({ agentSource, projectSource, targetRoot: join(projectSource, "stage") }),
      (error: unknown) => error instanceof Error && error.message.includes("source 밖")
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner workspace fingerprint는 package script 실행 가능 권한 변경을 구분한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-runner-stage-mode-"));
  const script = join(root, "check.sh");
  try {
    await writeFile(script, "#!/bin/sh\nexit 0\n", "utf8");
    await chmod(script, 0o755);
    const executable = await fingerprintVerifierWorkspace(root);
    await chmod(script, 0o644);
    const regular = await fingerprintVerifierWorkspace(root);
    assert.notEqual(executable, regular);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
