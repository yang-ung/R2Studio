import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, resolve } from "node:path";

/**
 * candidate test corpus나 TypeScript module을 실행하지 않는 image-owned 최소 acceptance
 * suite다. profile build 당시 복사한 verifier control-plane reference와 staged candidate의
 * bytes를 대조해, candidate top-level code가 evaluator process를 종료시키거나 schema를
 * monkey-patch해 PASS를 만들 수 없게 한다. 일반 기능·coverage 평가는 대신하지 않는다.
 */
async function main(): Promise<void> {
  const workspace = process.argv[2];
  if (!workspace || !isAbsolute(workspace)) throw new Error("control-plane verifier suite에는 절대 workspace 경로가 필요합니다.");
  assertHtmlShell(workspace);
  assertControlPlaneReferences(workspace);
}

function assertHtmlShell(workspace: string): void {
  const html = readFileSync(join(workspace, "web", "index.html"), "utf8");
  assert.match(html, /<div id="root"><\/div>/u, "web entry는 root mount point를 유지해야 합니다.");
  assert.match(html, /<script type="module" src="\/src\/main\.tsx"><\/script>/u, "web entry는 profile이 검사하는 main.tsx를 로드해야 합니다.");
}

function assertControlPlaneReferences(workspace: string): void {
  for (const relativePath of ["src/shared/verifier-registry.ts", "src/worker/verifiers.ts"]) {
    const candidateDigest = sha256(readFileSync(join(workspace, relativePath)));
    const referenceDigest = sha256(readFileSync(join(controlPlaneRoot(), relativePath)));
    assert.equal(candidateDigest, referenceDigest, `staged ${relativePath} control-plane source가 image-owned reference와 일치하지 않습니다.`);
  }
}

function controlPlaneRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "control-plane verifier suite 실행에 실패했습니다.");
  process.exitCode = 1;
});
