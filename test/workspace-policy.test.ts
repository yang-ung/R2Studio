import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import test from "node:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_WORKSPACE_ROOT_KEY,
  WORKSPACE_ROOTS_ENV,
  WorkspacePolicyError,
  defaultWorkspaceRoots,
  ensureWorkspaceReference,
  loadWorkspaceRoots,
  resolveWorkspaceReference,
  validateWorkspaceReference
} from "../src/worker/workspace-policy.js";

async function withWorkspaceRoots<T>(serialized: string | undefined, action: () => Promise<T> | T): Promise<T> {
  const previous = process.env[WORKSPACE_ROOTS_ENV];
  if (serialized === undefined) delete process.env[WORKSPACE_ROOTS_ENV];
  else process.env[WORKSPACE_ROOTS_ENV] = serialized;
  try {
    return await action();
  } finally {
    if (previous === undefined) delete process.env[WORKSPACE_ROOTS_ENV];
    else process.env[WORKSPACE_ROOTS_ENV] = previous;
  }
}

function hasWorkspaceCode(code: WorkspacePolicyError["code"]): (error: unknown) => boolean {
  return (error: unknown): boolean => error instanceof WorkspacePolicyError && error.code === code;
}

test("workspace root 환경 변수가 없으면 개발용 agents root를 사용하고, 이후 환경을 복구한다", async () => {
  await withWorkspaceRoots(undefined, () => {
    const roots = loadWorkspaceRoots();
    assert.equal(roots[DEFAULT_WORKSPACE_ROOT_KEY], resolve(process.cwd(), "runtime", "agents"));
    assert.equal(defaultWorkspaceRoots()[DEFAULT_WORKSPACE_ROOT_KEY], roots[DEFAULT_WORKSPACE_ROOT_KEY]);
  });
});

test("workspace reference는 안전한 논리 경로만 허용하고 기존 디렉터리를 canonical path로 해석한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-workspace-policy-"));
  try {
    const workspace = join(root, "builder", "workspace");
    await mkdir(workspace, { recursive: true });
    await withWorkspaceRoots(JSON.stringify({ agents: root }), async () => {
      const resolved = await resolveWorkspaceReference({ rootKey: "agents", relativePath: "builder/workspace" }, loadWorkspaceRoots());
      assert.equal(resolved.rootPath, await realDirectory(root));
      assert.equal(resolved.path, await realDirectory(workspace));
      await assert.rejects(resolveWorkspaceReference({ rootKey: "agents", relativePath: "builder/missing" }, loadWorkspaceRoots()), hasWorkspaceCode("PATH_UNAVAILABLE"));
    });

    assert.throws(() => validateWorkspaceReference({ rootKey: "agents", relativePath: "/tmp/workspace" }), hasWorkspaceCode("RELATIVE_PATH_ABSOLUTE"));
    assert.throws(() => validateWorkspaceReference({ rootKey: "agents", relativePath: "C:/workspace" }), hasWorkspaceCode("RELATIVE_PATH_ABSOLUTE"));
    assert.throws(() => validateWorkspaceReference({ rootKey: "agents", relativePath: "builder/../workspace" }), hasWorkspaceCode("RELATIVE_PATH_TRAVERSAL"));
    assert.throws(() => validateWorkspaceReference({ rootKey: "agents", relativePath: "builder\\workspace" }), hasWorkspaceCode("RELATIVE_PATH_BACKSLASH"));
    assert.throws(() => validateWorkspaceReference({ rootKey: "agents", relativePath: "builder/workspace", ignored: true }), hasWorkspaceCode("REFERENCE_INVALID"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace root와 대상이 디렉터리가 아니면 fail-closed한다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-workspace-policy-file-"));
  try {
    const rootFile = join(root, "not-a-root");
    const targetFile = join(root, "not-a-workspace");
    await writeFile(rootFile, "root", "utf8");
    await writeFile(targetFile, "workspace", "utf8");
    const targetRoots = loadWorkspaceRoots({ [WORKSPACE_ROOTS_ENV]: JSON.stringify({ agents: root }) });
    await assert.rejects(resolveWorkspaceReference({ rootKey: "agents", relativePath: "not-a-workspace" }, targetRoots), hasWorkspaceCode("PATH_NOT_DIRECTORY"));
    const fileRoots = loadWorkspaceRoots({ [WORKSPACE_ROOTS_ENV]: JSON.stringify({ agents: rootFile }) });
    await assert.rejects(resolveWorkspaceReference({ rootKey: "agents", relativePath: "anything" }, fileRoots), hasWorkspaceCode("ROOT_NOT_DIRECTORY"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("workspace symlink escape는 해석과 생성 모두 거부하고 외부 경로를 만들지 않는다", async () => {
  const root = await mkdtemp(join(tmpdir(), "r2studio-workspace-policy-root-"));
  const outside = await mkdtemp(join(tmpdir(), "r2studio-workspace-policy-outside-"));
  try {
    await symlink(outside, join(root, "escape"), "dir");
    const roots = loadWorkspaceRoots({ [WORKSPACE_ROOTS_ENV]: JSON.stringify({ agents: root }) });
    await assert.rejects(resolveWorkspaceReference({ rootKey: "agents", relativePath: "escape" }, roots), hasWorkspaceCode("SYMLINK_ESCAPE"));
    await assert.rejects(ensureWorkspaceReference({ rootKey: "agents", relativePath: "escape/new-workspace" }, roots), hasWorkspaceCode("SYMLINK_ESCAPE"));
    await assert.rejects(stat(join(outside, "new-workspace")));

    const created = await ensureWorkspaceReference({ rootKey: "agents", relativePath: "builder/new-workspace" }, roots);
    assert.equal((await stat(created.path)).isDirectory(), true);
    assert.equal((await resolveWorkspaceReference({ rootKey: "agents", relativePath: "builder/new-workspace" }, roots)).path, created.path);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("workspace root 환경 값은 JSON 객체의 절대 경로 map이어야 한다", () => {
  assert.throws(() => loadWorkspaceRoots({ [WORKSPACE_ROOTS_ENV]: "[\"/tmp\"]" }), hasWorkspaceCode("ROOTS_SHAPE_INVALID"));
  assert.throws(() => loadWorkspaceRoots({ [WORKSPACE_ROOTS_ENV]: "{" }), hasWorkspaceCode("ROOTS_JSON_INVALID"));
  assert.throws(() => loadWorkspaceRoots({ [WORKSPACE_ROOTS_ENV]: JSON.stringify({ agents: "relative/root" }) }), hasWorkspaceCode("ROOT_PATH_INVALID"));
});

async function realDirectory(path: string): Promise<string> {
  return realpath(path);
}
